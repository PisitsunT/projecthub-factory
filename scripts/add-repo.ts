import { execFileSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { CONFIG_PATH } from "../lib/config";
import { failureReason } from "../lib/exec";
import { localHost } from "../lib/host";
import { isWindows } from "../lib/platform";
import { commandText, RUNNER_ROOT } from "../lib/release";
import { addT3Project, addToConfig, commitsHooks, wireMachine } from "../lib/wire-machine";
import { writeShims } from "./write-file";

// Has this machine work in a clone that is on it already, with nothing committed to the repository:
// the hooks go into the user's own Claude Code setup, as for the clones the runner makes.
// scripts/install-target.ts commits them to the repository instead.
//   bun scripts/add-repo.ts <path to a git repo>

const given = process.argv[2];
if (!given || !existsSync(join(given, ".git"))) {
  console.error(`usage: ${commandText("add-repo", "add-repo.ts")} <path to a git repo>`);
  process.exit(1);
}
// Git and T3 print a path in full, so a short or linked one would never match theirs.
const target = isWindows ? realpathSync.native(given) : realpathSync(resolve(given));

const onPath = (command: string) => {
  try {
    execFileSync(command, ["--version"], { stdio: "ignore", windowsHide: true });
    return true;
  } catch {
    return false;
  }
};

try {
  writeShims(RUNNER_ROOT);
  for (const path of await wireMachine(localHost)) console.log(`changed   ${path}`);
  await addT3Project(target, localHost);
  addToConfig(target);
  console.log(`added     ${target} to factory.repos in ${CONFIG_PATH}`);
  if (commitsHooks(target) && !onPath("bun")) console.log(`${target} commits the factory's hooks, which start with bun. Install Bun (https://bun.sh), or its jobs report nothing.`);
  console.log(`A runner that is on takes it when it restarts: ${commandText("restart", "install-runner.ts --restart")}`);
} catch (error) {
  console.error(`not added: ${failureReason(error)}`);
  process.exit(1);
}
process.exit(0);
