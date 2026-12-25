import { spawn } from "node:child_process";
import { existsSync, mkdirSync, openSync, rmSync, writeSync } from "node:fs";
import { delimiter, dirname } from "node:path";
import { killTree, runnerLogPath, runnerStopPath } from "../lib/platform";
import { RUNNER_ROOT, startCommand } from "../lib/release";

// What launchd does for the runner on a Mac, for Windows, where Task Scheduler only starts things:
// keeps runner/index.ts running, sends its output to the log, and ends it gently when the stop file
// appears. scripts/install-runner-windows.ts registers it.
//   bun runner/supervise.ts [entry]     entry replaces runner/index.ts, for checks

const RESTART_MS = 10_000;
const STOP_GRACE_MS = 20_000;
const POLL_MS = 500;

const [program, ...args] = process.argv[2] ? [process.execPath, process.argv[2]] : startCommand("run", "runner/index.ts");
const stopPath = runnerStopPath();
mkdirSync(dirname(stopPath), { recursive: true });
// One left by a stop that found no supervisor must not end this one.
rmSync(stopPath, { force: true });
const output = openSync(runnerLogPath(), "a");
const log = (event: string, detail: Record<string, unknown> = {}) => writeSync(output, `${JSON.stringify({ at: new Date().toISOString(), event, ...detail })}\n`);

// The runner starts `bun` by name; a task's PATH may not have it.
process.env.PATH = [dirname(process.execPath), process.env.PATH].filter(Boolean).join(delimiter);

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const stopAsked = () => existsSync(stopPath);

/** One life of the runner; resolves when it has exited. */
const runOnce = () =>
  new Promise<void>((resolve) => {
    const child = spawn(program!, args, { cwd: RUNNER_ROOT, stdio: ["ignore", output, output, "ipc"], windowsHide: true });
    let force: ReturnType<typeof setTimeout> | undefined;
    const poll = setInterval(() => {
      if (force || !stopAsked()) return;
      force = setTimeout(() => {
        log("supervisor:killed", { afterMs: STOP_GRACE_MS });
        killTree(child);
      }, STOP_GRACE_MS);
      if (child.connected) child.send("stop");
    }, POLL_MS);
    const done = (detail: Record<string, unknown>) => {
      clearInterval(poll);
      clearTimeout(force);
      log("supervisor:exit", detail);
      resolve();
    };
    child.once("error", (error) => done({ error: error.message }));
    child.once("exit", (code, signal) => done({ code, signal }));
  });

while (!stopAsked()) {
  const startedAt = Date.now();
  await runOnce();
  while (!stopAsked() && Date.now() - startedAt < RESTART_MS) await sleep(POLL_MS);
}
rmSync(stopPath, { force: true });
process.exit(0);
