import { spawn, spawnSync } from "node:child_process";
import { readSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { loadLimits } from "../lib/config";
import { identify, type Machine } from "../lib/machine-id";
import { connectCode, hashesOf, newMachineKey } from "../lib/machine-key";
import type { MachineRequest } from "../lib/machine-requests";
import { panelUrl } from "../lib/panel-url";
import { installedT3, isLinux, isWindows, samePath, t3Places } from "../lib/platform";
import { commandText, loadEnvFiles, programPath, readRelease, RUNNER_ROOT } from "../lib/release";
import { readT3Runtime } from "../lib/t3-state";
import { hello, panelOrigin, readRawConfig, Refused, saveKey, writeRawConfig } from "./panel-connection";
import { keepClaudeOnPath, refreshPath, runLine, tools, works } from "./setup-tools";

// Sets this machine up from nothing, and is what the command on the panel's Machines page runs
// (lib/setup-script.ts): installs what is missing, signs in where that is needed, connects the
// machine with a click in the panel, lets it clone its repositories and starts the runner. Each step
// looks at what is there first, so running it again finishes one that stopped halfway.
//   factory-runner setup [--panel https://<panel>] [--yes] [--no-browser] [--no-clone] [--no-start]
// --yes answers its questions with yes, --no-clone the one about cloning with no; --no-start leaves
// the runner off.

const { values: args } = parseArgs({
  options: { panel: { type: "string" }, yes: { type: "boolean", short: "y" }, "no-browser": { type: "boolean" }, "no-clone": { type: "boolean" }, "no-start": { type: "boolean" } },
});
const REPOS_FOLDER = "~/factory-repos";
const POLL_MS = 3_000;
/** As long as the panel keeps a request (lib/machine-requests.ts). */
const WAIT_MS = 10 * 60_000;
const T3_START_MS = 45_000;

const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));
const interactive = Boolean(process.stdin.isTTY);
/** What is left for the person at the end; none of it keeps the machine from being set up. */
const leftToDo: string[] = [];

/** A line from the terminal. Read without a stream, so nothing of this process holds the terminal when an installer or a sign-in takes it over. */
function readLine(): string {
  const byte = Buffer.alloc(1);
  const bytes: number[] = [];
  for (;;) {
    let read = 0;
    try {
      read = readSync(0, byte, 0, 1, null);
    } catch (error) {
      // Windows reports the end of the input as an error.
      if ((error as NodeJS.ErrnoException).code !== "EAGAIN") return "no";
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
      continue;
    }
    if (read === 0) return bytes.length > 0 ? Buffer.from(bytes).toString("utf8") : "no";
    if (byte[0] === 10) break;
    bytes.push(byte[0]!);
  }
  return Buffer.from(bytes).toString("utf8").trim();
}

/** Yes on Enter. Without a terminal, only --yes says it. */
function agrees(question: string) {
  if (args.yes) return true;
  if (!interactive) return false;
  process.stdout.write(`${question} [Y/n] `);
  return /^(y|yes|)$/i.test(readLine());
}

const step = (title: string) => console.log(`\n== ${title}`);
const run = (command: string, ...rest: string[]) => spawnSync(command, rest, { stdio: "inherit" }).status === 0;
const output = (command: string, ...rest: string[]) => {
  const { status, stdout } = spawnSync(command, rest, { encoding: "utf8", windowsHide: true, timeout: 60_000 });
  return status === 0 ? stdout.trim() : undefined;
};
const jsonOf = <T>(text: string | undefined): T | undefined => {
  try {
    return text === undefined ? undefined : (JSON.parse(text) as T);
  } catch {
    return undefined;
  }
};

/** Installs what is missing, after saying how; throws when something still is. */
function installTools() {
  step("Programs");
  refreshPath();
  const all = tools();
  const missing = all.filter((tool) => !tool.present());
  for (const tool of all) if (!missing.includes(tool)) console.log(`found     ${tool.name}`);
  const can = missing.filter((tool) => tool.install.length > 0);
  if (can.length > 0) {
    console.log(`\nMissing, and installed with their makers' own installers:`);
    for (const tool of can) console.log(`  ${tool.name}: ${tool.install.join(" && ")}`);
    if (agrees("Install them now?")) {
      for (const tool of can) {
        console.log(`\ninstalling ${tool.name}`);
        if (!tool.install.every(runLine)) console.log(`${tool.name}'s installer failed`);
      }
      refreshPath();
      if (keepClaudeOnPath()) {
        console.log("added     Claude Code's folder to your PATH");
        if (installedT3() && samePath(installedT3()!, t3Places()[0])) leftToDo.push("Close T3 Code and open it again, so it finds Claude Code.");
      }
    }
  }
  const still = missing.filter((tool) => !tool.present());
  if (still.length > 0) throw new Error(`install these, then run the same command again:\n${still.map((tool) => `  ${tool.name}: ${tool.byHand}`).join("\n")}`);
}

/** The GitHub sign-in that threads fetch, push and open pull requests with. */
function signInToGitHub() {
  const signedIn = () => works("gh", "auth", "status", "--hostname", "github.com");
  if (!signedIn() && interactive) run("gh", "auth", "login", "--hostname", "github.com", "--git-protocol", "https", "--web");
  if (!signedIn()) return void leftToDo.push("Sign in to GitHub: gh auth login");
  console.log("signed in GitHub");
  // Git with no helper would ask for a password nobody is there to type.
  if (output("git", "config", "--get-urlmatch", "credential.helper", "https://github.com") === undefined) works("gh", "auth", "setup-git", "--hostname", "github.com");
  if (output("git", "config", "--global", "user.email") !== undefined) return;
  // Without a name git refuses to commit.
  const user = jsonOf<{ login: string; id: number }>(output("gh", "api", "user"));
  if (!user?.login) return void leftToDo.push('Tell git who you are: git config --global user.name "…" and git config --global user.email "…"');
  if (output("git", "config", "--global", "user.name") === undefined) works("git", "config", "--global", "user.name", user.login);
  works("git", "config", "--global", "user.email", `${user.id}+${user.login}@users.noreply.github.com`);
  console.log(`set       git's name and email to ${user.login}'s on GitHub`);
}

function signInToClaude() {
  const signedIn = () => jsonOf<{ loggedIn?: boolean }>(output("claude", "auth", "status"))?.loggedIn === true;
  if (!signedIn() && interactive) run("claude", "auth", "login");
  if (signedIn()) console.log("signed in Claude Code");
  else leftToDo.push("Sign in to Claude Code: claude auth login");
}

function installPstack() {
  const present = () => (jsonOf<{ id: string; enabled?: boolean }[]>(output("claude", "plugin", "list", "--json")) ?? []).some((p) => p.id.startsWith("pstack@") && p.enabled !== false);
  if (!present()) {
    const { repo } = loadLimits().sandbox.pstack;
    console.log(`installing PStack, Claude Code's plugin from github.com/${repo}`);
    works("claude", "plugin", "marketplace", "add", repo);
    works("claude", "plugin", "install", `pstack@${repo.split("/")[1]}`);
  }
  if (present()) console.log("found     PStack");
  else leftToDo.push("Install the PStack plugin in Claude Code; jobs run without it, but not as well.");
}

/** T3 has to run for jobs to start. Its desktop app is opened by a person; without one, it is a service. */
async function startT3() {
  if (readT3Runtime().up) return console.log("running   T3 Code");
  const [app, cli] = t3Places();
  if (installedT3() !== cli) return void leftToDo.push(installedT3() === app ? "Open T3 Code. It has to be running for jobs to start." : "Start T3 Code. It has to be running for jobs to start.");
  const byHand = "Start T3 Code: t3 service install. It has to be running for jobs to start.";
  if (!agrees("T3 Code has to be running for jobs to start. Run it as a background service?")) return void leftToDo.push(byHand);
  runLine(isWindows ? `& '${cli.replaceAll("'", "''")}' service install` : `'${cli.replaceAll("'", "'\\''")}' service install`);
  for (const end = Date.now() + T3_START_MS; !readT3Runtime().up && Date.now() < end; ) await pause(1_000);
  if (readT3Runtime().up) console.log("running   T3 Code");
  else leftToDo.push(byHand);
}

function openBrowser(url: string) {
  if (args["no-browser"] || (isLinux && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY)) return;
  const [command, ...rest] = isWindows ? ["rundll32.exe", "url.dll,FileProtocolHandler", url] : [isLinux ? "xdg-open" : "open", url];
  const child = spawn(command!, rest, { stdio: "ignore", detached: true });
  // The address is on the screen as well.
  child.on("error", () => {});
  child.unref();
}

/** Whether the key this machine has still opens this panel. A key is never shown to another panel than its own. */
async function connected(origin: string, machine: Machine) {
  const saved = readRawConfig();
  if (!saved.machineKey || saved.panelUrl !== origin) return false;
  try {
    await hello(origin, saved.machineKey, machine.id);
    return true;
  } catch (error) {
    if (error instanceof Refused && (error.status === 401 || error.status === 403)) return false;
    throw error;
  }
}

/**
 * Makes a key, and has someone signed in to the panel let it in: only its hashes are sent, and the
 * code both sides show follows from them. The key works once the panel takes it.
 */
async function connect(origin: string, machine: Machine) {
  const key = newMachineKey();
  const hashes = hashesOf(key);
  const code = connectCode(hashes.key_hash);
  const request: MachineRequest = { machine: machine.id, name: machine.name, system: isWindows ? "Windows" : isLinux ? "Linux" : "macOS", ...hashes };
  const res = await fetch(`${origin}/api/runner/connect`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(request),
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(((await res.json().catch(() => ({}))) as { error?: string }).error ?? `${origin} answered ${res.status}`);

  const url = `${origin}/machines?connect=${code}`;
  console.log(`\nOpen this page, signed in to the panel, and check that it shows the same code:\n\n  ${url}\n\n  Code: ${code}\n\nWaiting for you there, for ten minutes…`);
  openBrowser(url);
  for (const end = Date.now() + WAIT_MS; Date.now() < end; ) {
    await pause(POLL_MS);
    try {
      const { ingestUrl } = await hello(origin, key, machine.id);
      saveKey(key, origin, ingestUrl ?? readRawConfig().ingestUrl);
      return;
    } catch (error) {
      // 401 until someone lets it in, and a network that drops for a moment is no reason to stop.
      if (error instanceof Refused ? error.status !== 401 && error.status < 500 : !(error instanceof TypeError || (error as Error).name === "TimeoutError")) throw error;
    }
  }
  throw new Error("nobody let this machine in within ten minutes; run the same command again");
}

function chooseRepositories() {
  const { factory = {} } = readRawConfig();
  if (factory.cloneReposInto) return console.log(`clones    into ${factory.cloneReposInto}`);
  if ((factory.repos?.length ?? 0) > 0) return console.log(`works in  ${factory.repos!.join(", ")}`);
  console.log(`This machine can clone every repository it may work in to ${REPOS_FOLDER} by itself, now and when one is added in the panel.
It then runs those repositories' code, and the factory's hooks go into your own Claude Code settings.`);
  if (args["no-clone"] || !agrees("Do that?")) return void leftToDo.push(`Give it a repository: ${programPath()} add-repo <folder of a clone>, then ${programPath()} restart`);
  writeRawConfig({ ...readRawConfig(), factory: { ...factory, cloneReposInto: REPOS_FOLDER } });
  console.log(`clones    into ${join(homedir(), REPOS_FOLDER.slice(2))}`);
}

function startRunner(replacedKey: boolean) {
  // A runner that is on read its key when it started.
  const [program, ...rest] = readRelease() ? [programPath(), replacedKey ? "restart" : "install"] : [process.execPath, join(RUNNER_ROOT, "scripts/install-runner.ts"), ...(replacedKey ? ["--restart"] : [])];
  if (!run(program!, ...rest)) throw new Error("the runner did not start; what it said is above. Run the same command again once that is solved");
}

async function setup() {
  loadEnvFiles();
  const origin = panelOrigin(args.panel ?? readRawConfig().panelUrl ?? panelUrl());
  const machine = await identify(readRawConfig().factory?.machineId);
  console.log(`Setting up ${machine.name} for ${origin}`);

  installTools();

  step("Sign-ins");
  signInToGitHub();
  signInToClaude();
  installPstack();
  await startT3();

  step("The panel");
  const already = await connected(origin, machine);
  if (!already) await connect(origin, machine);
  console.log(`connected ${machine.name} (machine ID ${machine.id})`);

  step("Repositories");
  chooseRepositories();

  step("The runner");
  if (args["no-start"]) leftToDo.push(`Start the runner: ${commandText("install", "install-runner.ts")}`);
  else startRunner(!already);

  console.log(`\nDone. ${machine.name} is on ${origin}/machines`);
  if (leftToDo.length > 0) console.log(`\nStill to do:\n${leftToDo.map((line) => `  - ${line}`).join("\n")}`);
}

try {
  await setup();
  process.exit(0);
} catch (error) {
  console.error(`\nnot set up: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
