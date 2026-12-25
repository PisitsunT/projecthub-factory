import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { samePath } from "../lib/platform";
import { programPath, readRelease, unpackedRoot } from "../lib/release";
import { COMMANDS, isCommand, USAGE } from "./commands";
import { swapIn, unpack, type Build } from "./files";
import { update } from "./update";

// factory-runner: the runner as one file, for a machine without a checkout or Bun. It is a Bun
// executable that carries the bundled entry points and the playbooks (scripts/build-runner.ts),
// unpacks them once per release and runs them from there, so they find each other as in a checkout.

/** Runs the program at its place on this machine, and ends as it did. */
function handOver(args: readonly string[]): never {
  const { status, error } = spawnSync(programPath(), args, { stdio: "inherit" });
  if (error) throw error;
  process.exit(status ?? 1);
}

async function dispatch(build: Build, args: string[]) {
  const [name = "help", ...rest] = args;
  if (name === "version" || name === "--version") return console.log(`factory-runner ${build.version} (${build.commit})`);
  if (name === "help" || name === "--help") return console.log(USAGE);
  if (name !== "update" && !isCommand(name)) {
    console.error(`factory-runner has no command ${name}\n\n${USAGE}`);
    process.exit(2);
  }

  // A download run from anywhere else only puts itself in place; an older one never replaces what is there unless asked to install.
  const program = programPath();
  if (!existsSync(program) || !samePath(realpathSync.native(process.execPath), realpathSync.native(program))) {
    if (!existsSync(program) || name === "install") {
      mkdirSync(dirname(program), { recursive: true });
      const next = `${program}.next`;
      copyFileSync(process.execPath, next);
      swapIn(next, program);
    }
    handOver(args);
  }

  if (name === "update") {
    if ((await update(build)) && !rest.includes("--no-restart")) handOver(["restart", "--if-installed"]);
    return;
  }

  const root = unpackedRoot();
  const before = readRelease(root);
  const replaced = before?.commit !== build.commit;
  if (replaced) unpack(build, root);
  const command = COMMANDS[name];
  const extra: readonly string[] = "args" in command ? command.args : [];
  const entry = join(root, command.entry);
  // The service of an earlier release would go on running it.
  const restart = name === "install" && replaced && before !== null ? ["--restart"] : [];
  process.argv.splice(1, process.argv.length, entry, ...extra, ...restart, ...rest);
  await import(pathToFileURL(entry).href);
}

export async function main(build: Build) {
  try {
    await dispatch(build, process.argv.slice(2));
  } catch (error) {
    console.error(`factory-runner: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
