import { shellQuote } from "./box-host";
import type { JobHost } from "./host";

// Runner only. What a T3 thread is to a Modal job, a background `claude -p` is to a job in a Box: it
// starts, it can be asked how it is doing, it can be resumed with a message, and it can be stopped.
// The run lives in its own directory in the box and outlives any one request to it:
//
//   prompt.txt   what the run was started with
//   run.sh       the script that runs claude and records its exit code
//   pid          the script's process id
//   out.json     claude's final JSON result
//   exit         the exit code, written last; its absence while the process lives means "running"
//   interrupted  present when `interrupt` ended the run

export type RunSpec = {
  /** The run's directory in the box. */
  dir: string;
  /** The checkout claude works in. */
  repo: string;
  prompt: string;
  model: string;
  /** Stops the run once it has spent this much, in the cost claude reports. */
  maxUsd?: number;
  /** The session of an earlier run, to continue it with this prompt as the next message. */
  resume?: string;
  /** Directories put first on PATH, such as the one holding the factory's gh and factory-verify. */
  path?: string[];
};

export type RunResult = {
  text: string;
  sessionId: string | null;
  costUsd: number | null;
  turns: number | null;
  durationMs: number | null;
  isError: boolean;
  /** claude's subtype: "success", "error_max_budget_usd", "error_max_turns" and so on. */
  subtype: string | null;
};

export type RunStatus =
  | { state: "none" }
  | { state: "running" }
  | { state: "finished"; exitCode: number; result: RunResult | null }
  | { state: "died"; interrupted: boolean };

const SAFE_WORD = /^[\w.\-:/@]+$/;
const SAFE_SESSION = /^[0-9a-fA-F-]{8,64}$/;

/** The script a run executes. Pure, so a regression can read it. */
export function runScript({ dir, repo, model, maxUsd, resume, path = [] }: RunSpec) {
  if (!SAFE_WORD.test(model)) throw new Error(`not a model name: ${model}`);
  if (resume !== undefined && !SAFE_SESSION.test(resume)) throw new Error("not a session id");
  if (maxUsd !== undefined && !(maxUsd > 0 && maxUsd < 1000)) throw new Error("maxUsd must be between 0 and 1000");
  const flags = ["-p", "--model", model, "--dangerously-skip-permissions", ...(maxUsd !== undefined ? ["--max-budget-usd", String(maxUsd)] : []), ...(resume !== undefined ? ["--resume", resume] : []), "--output-format", "json"];
  const q = shellQuote;
  return [
    "#!/bin/sh",
    ...(path.length > 0 ? [`PATH=${path.map(q).join(":")}:$PATH; export PATH`] : []),
    `cd ${q(repo)} || { echo 1 > ${q(`${dir}/exit`)}; exit 1; }`,
    `claude ${flags.join(" ")} "$(cat ${q(`${dir}/prompt.txt`)})" > ${q(`${dir}/out.json`)} 2> ${q(`${dir}/err.log`)}`,
    `echo $? > ${q(`${dir}/exit`)}`,
    "",
  ].join("\n");
}

/** Starts the run in the background and returns once it is going. The run keeps its own record of how it ends. */
export async function startRun(host: JobHost, spec: RunSpec) {
  const { dir } = spec;
  const script = runScript(spec);
  await host.run("sh", ["-c", `mkdir -p ${shellQuote(dir)} && rm -f ${shellQuote(`${dir}/exit`)} ${shellQuote(`${dir}/out.json`)} ${shellQuote(`${dir}/interrupted`)}`], { timeoutMs: 30_000 });
  await host.writeFile(`${dir}/prompt.txt`, spec.prompt);
  await host.writeFile(`${dir}/run.sh`, script);
  await host.run("sh", ["-c", `nohup sh ${shellQuote(`${dir}/run.sh`)} > /dev/null 2>&1 & echo $! > ${shellQuote(`${dir}/pid`)}`], { timeoutMs: 30_000 });
}

/** claude's JSON result: one object, or in some versions a list of events that ends with it. */
export function parseResult(text: string): RunResult | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  const entries = Array.isArray(parsed) ? parsed : [parsed];
  const last = [...entries].reverse().find((e): e is Record<string, unknown> => typeof e === "object" && e !== null && (e as { type?: unknown }).type === "result");
  if (!last) return null;
  const num = (value: unknown) => (typeof value === "number" ? value : null);
  const str = (value: unknown) => (typeof value === "string" ? value : null);
  return {
    text: str(last.result) ?? "",
    sessionId: str(last.session_id),
    costUsd: num(last.total_cost_usd),
    turns: num(last.num_turns),
    durationMs: num(last.duration_ms),
    isError: last.is_error === true,
    subtype: str(last.subtype),
  };
}

/** How the run is doing, from what it left in its directory and whether its process is alive. */
export async function runStatus(host: JobHost, dir: string): Promise<RunStatus> {
  const finished = async (): Promise<RunStatus | null> => {
    const code = await host.readFile(`${dir}/exit`);
    if (code === null) return null;
    const out = await host.readFile(`${dir}/out.json`);
    return { state: "finished", exitCode: Number(code.trim()), result: out === null ? null : parseResult(out) };
  };
  const done = await finished();
  if (done) return done;
  const pid = await host.readFile(`${dir}/pid`);
  if (pid === null) return { state: "none" };
  const alive = await host.run("sh", ["-c", `kill -0 ${Number(pid.trim())} 2>/dev/null`], { timeoutMs: 30_000 }).then(
    () => true,
    () => false,
  );
  if (alive) return { state: "running" };
  // The process may have ended between the two looks, with its exit code written in between.
  return (await finished()) ?? { state: "died", interrupted: await host.exists(`${dir}/interrupted`) };
}

/** Ends the run and what it started. A run already over is left as it is. */
export async function interruptRun(host: JobHost, dir: string) {
  const pid = Number((await host.readFile(`${dir}/pid`))?.trim());
  if (!Number.isInteger(pid) || pid <= 0) return;
  await host.run("sh", ["-c", `touch ${shellQuote(`${dir}/interrupted`)}; pkill -TERM -P ${pid} 2>/dev/null; kill -TERM ${pid} 2>/dev/null; true`], { timeoutMs: 30_000 });
}
