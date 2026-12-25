import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { isWindows } from "./platform";
import { SHIM_DIR } from "./target-wiring";

// The factory's code runs from a checkout or from the folder the downloaded factory-runner program
// unpacks itself into (cli/main.ts). That folder has the checkout's layout, each entry point bundled
// at its own path, plus release.json, which a checkout never has.

/** The checkout, or the unpacked folder: every entry point and every module here sits one folder below it. */
export const RUNNER_ROOT = join(import.meta.dirname, "..");

export const releaseSchema = z.object({
  version: z.string().min(1),
  commit: z.string().min(1),
  /** owner/name on GitHub, where `factory-runner update` looks for the next one. */
  repo: z.string().min(1),
});
export type Release = z.infer<typeof releaseSchema>;

export const RELEASE_FILE = "release.json";

/** What was unpacked at `root`, or null for a checkout or a folder that was not finished. */
export function readRelease(root = RUNNER_ROOT): Release | null {
  const path = join(root, RELEASE_FILE);
  if (!existsSync(path)) return null;
  try {
    return releaseSchema.parse(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    return null;
  }
}

/** Where the program lives once it is on a machine, next to the shims. The services and hooks name this path. */
export const programPath = () => join(homedir(), SHIM_DIR, isWindows ? "factory-runner.exe" : "factory-runner");

/** Where the program unpacks itself. One folder for every version: running threads were told paths in it. */
export const unpackedRoot = () => join(homedir(), SHIM_DIR, "..", "app");

/** The command line that starts one of the runner's processes. */
export const startCommand = (command: "run" | "supervise", entry: string) =>
  readRelease() ? [programPath(), command] : [process.execPath, join(RUNNER_ROOT, entry)];

/** How someone at this machine's terminal runs one of the factory's commands. */
export const commandText = (command: string, script: string) => (readRelease() ? `${programPath()} ${command}` : `bun scripts/${script}`);

/** The commit this code was built from. */
export async function runnerCommit() {
  const release = readRelease();
  if (release) return release.commit;
  return (await promisify(execFile)("git", ["rev-parse", "HEAD"], { cwd: RUNNER_ROOT, timeout: 5_000 })).stdout.trim();
}

/** Reads this machine's tokens: the checkout's .env.local, then the one beside the config. What is set already stays. */
export function loadEnvFiles() {
  const config = process.env.PROJECTHUB_FACTORY_CONFIG ?? join(homedir(), ".config/projecthub-factory/config.json");
  for (const path of [join(RUNNER_ROOT, ".env.local"), join(dirname(config), ".env.local")]) if (existsSync(path)) process.loadEnvFile(path);
}
