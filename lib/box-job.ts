import { interruptRun, runStatus, startRun, type RunSpec } from "./box-agent";
import { BOX_HOME, boxPaths } from "./box-setup";
import type { JobHost } from "./host";

// Runner only. A job in a Box has no T3 thread; its "thread" is the one background `claude -p` in the
// box's run directory (lib/box-agent.ts). jobs.t3_thread_id holds `box:<box id>` for it, and
// jobs.sandbox_id the same, so every place that reaches a job's thread reaches its box.

export const BOX_PREFIX = "box:";
export const boxRef = (boxId: string) => `${BOX_PREFIX}${boxId}`;
export const isBoxRef = (ref: string | null | undefined): ref is string => Boolean(ref?.startsWith(BOX_PREFIX));
export const boxIdOf = (ref: string) => ref.slice(BOX_PREFIX.length);

/** The one run directory of a job's box; a resumed run reuses it. */
export const BOX_RUN_DIR = `${boxPaths(BOX_HOME).runsDir}/main`;

/** What a run was started with, kept in the box so a later message can continue it the same way. */
type JobRunSpec = { model: string; maxUsd?: number };

const specPath = `${BOX_RUN_DIR}/spec.json`;

const runSpec = (prompt: string, { model, maxUsd }: JobRunSpec, resume?: string): RunSpec => ({
  dir: BOX_RUN_DIR,
  repo: boxPaths(BOX_HOME).repoDir,
  prompt,
  model,
  ...(maxUsd !== undefined && { maxUsd }),
  ...(resume !== undefined && { resume }),
  path: [boxPaths(BOX_HOME).bin],
});

/** Starts the job's first run. */
export async function startJobRun(host: JobHost, prompt: string, spec: JobRunSpec) {
  await host.writeFile(specPath, JSON.stringify(spec));
  await startRun(host, runSpec(prompt, spec));
}

/** How the job's thread reads: a run in progress is running, a run that ended (or left no trace) is stopped. */
export async function readJobRun(host: JobHost) {
  const status = await runStatus(host, BOX_RUN_DIR);
  switch (status.state) {
    case "running":
      return { state: "running" as const, status: "running", lastMessage: null };
    case "none":
      return { state: "stopped" as const, status: "no run", lastMessage: null };
    case "finished":
      return { state: "stopped" as const, status: status.result?.subtype ?? `exit ${status.exitCode}`, lastMessage: status.result?.text || null };
    case "died":
      return { state: "stopped" as const, status: status.interrupted ? "interrupted" : "died", lastMessage: null };
    default: {
      const never: never = status;
      throw new Error(`unknown run status ${JSON.stringify(never)}`);
    }
  }
}

/** Whether a run exists in the box: one that started, even if it is over. */
export async function jobRunStarted(host: JobHost) {
  return (await runStatus(host, BOX_RUN_DIR)).state !== "none";
}

/** Continues the last run's session with `message`. A run still going cannot take one: the caller tries again on a later pass. */
export async function sendToJobRun(host: JobHost, message: string) {
  const status = await runStatus(host, BOX_RUN_DIR);
  if (status.state === "none" || status.state === "running") throw new Error("the box's run has not ended, so it cannot take a message yet");
  const sessionId = status.state === "finished" ? status.result?.sessionId : null;
  if (!sessionId) throw new Error("the box's last run left no session to continue");
  const saved = await host.readFile(specPath);
  const spec = saved ? (JSON.parse(saved) as JobRunSpec) : null;
  if (!spec) throw new Error("the box has no record of how its run started");
  await startRun(host, runSpec(message, spec, sessionId));
}

export const interruptJobRun = (host: JobHost) => interruptRun(host, BOX_RUN_DIR);
