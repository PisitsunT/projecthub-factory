import { execFile, execFileSync, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, posix } from "node:path";

// What differs between the machines a runner can live on. macOS keeps using the tools by name;
// Windows needs T3 without its .cmd launcher, Git's bash instead of WSL's, and its own paths.

export const isWindows = process.platform === "win32";
export const isLinux = process.platform === "linux";

/** A program as execFile takes it: `args` go before the caller's, `env` on top of the process's. */
export type Program = { command: string; args: string[]; env?: Record<string, string> };

/**
 * The program T3's Windows launcher starts, read from the launcher's own text. cmd.exe expands
 * %NAME% and runs what follows an & in a batch file's arguments, and a job's title is one of them,
 * so the launcher itself is never run.
 */
export function parseT3Launcher(text: string, env: Readonly<Record<string, string | undefined>> = process.env): Program | undefined {
  // The desktop app's launcher starts a script; the command line installer's is the program alone.
  const start = /^"([^"%]+\.exe)" (?:"([^"%]+\.[cm]?js)" )?%\*\s*$/im.exec(text);
  if (!start) return undefined;
  const set: Record<string, string> = {};
  for (const [, unless, name, value] of text.matchAll(/^(?:if not defined (\w+) )?set "(\w+)=([^"%]*)"\s*$/gim)) {
    if (!unless || !env[unless]) set[name!] = value!;
  }
  return { command: start[1]!, args: start[2] ? [start[2]] : [], env: set };
}

/** Where T3 puts its command, whether or not that is on the PATH: the desktop app in its own folder, the command line installer in ~/.local/bin. */
export function t3Places(home = homedir()): [app: string, cli: string] {
  const name = isWindows ? "t3.cmd" : "t3";
  return [join(home, ".t3", "bin", name), join(home, ".local", "bin", name)];
}
export const installedT3 = () => t3Places().find((path) => existsSync(path));

/** The T3 CLI by the name callers compare and log; T3 exports its path to the sessions it starts, and the LaunchAgent sets it. */
export const t3Name = () => process.env.T3CODE_CLI_PATH ?? (isWindows ? (installedT3() ?? t3Places()[0]) : "t3");

/** How to start the T3 CLI on this machine. A launcher it cannot read throws rather than going through cmd.exe. */
export function t3Program(name = t3Name()): Program {
  if (!isWindows || !/\.(cmd|bat)$/i.test(name)) return { command: name, args: [] };
  const program = parseT3Launcher(readFileSync(name, "utf8"));
  if (!program) throw new Error(`${name} is not a T3 launcher this factory can read; set T3CODE_CLI_PATH to a T3 executable`);
  return program;
}

let gitShells: string | undefined;

/** Git for Windows' bin directory, found from the git on PATH. */
function gitShellDir() {
  if (gitShells) return gitShells;
  const execPath = execFileSync("git", ["--exec-path"], { encoding: "utf8", windowsHide: true }).trim();
  const dir = join(execPath, "..", "..", "..", "bin");
  if (!existsSync(join(dir, "bash.exe"))) throw new Error(`Git for Windows has no bash.exe in ${dir}; reinstall it with Git Bash`);
  return (gitShells = dir);
}

/** `bash` or `sh` on this machine. On Windows the bash on PATH is usually WSL's, which sees another file system. */
export const shell = (name: "bash" | "sh") => (isWindows ? join(gitShellDir(), `${name}.exe`) : name);

/**
 * Makes npm, pnpm and Yarn 1 run package scripts with sh on Windows, as they do elsewhere. Their
 * default there is cmd.exe, which takes `;` as plain text, so `jest; exit 1` could pass. pnpm 11 and
 * later read only their own name. Bun and later Yarns bring a shell of their own.
 */
export const scriptShellEnv = (): Record<string, string> => (isWindows ? { npm_config_script_shell: shell("sh"), pnpm_config_script_shell: shell("sh") } : {});

/** A command as this machine runs it: T3 by its CLI's name and the two shells are looked up, anything else is itself. */
export function localProgram(command: string): Program {
  if (command === t3Name()) return t3Program(command);
  // The downloaded factory-runner is Bun itself once it is told so; Bun ignores this.
  if (command === process.execPath) return { command, args: [], env: { BUN_BE_BUN: "1" } };
  return { command: command === "bash" || command === "sh" ? shell(command) : command, args: [] };
}

/** Ends a process at once, and on Windows, where its children would go on without it, the tree under it. */
export function killTree(child: ChildProcess) {
  if (!isWindows || child.pid === undefined) return void child.kill("SIGKILL");
  execFile("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true }, (error) => {
    if (error) child.kill("SIGKILL");
  });
}

const isWindowsPath = (path: string) => /^(?:[A-Za-z]:[\\/]|\\\\)/.test(path);

/** One spelling per path, for comparing: git prints C:/x where T3 and Claude Code print C:\x or c:\x. Other paths are unchanged. */
export function comparablePath(path: string) {
  if (!isWindowsPath(path)) return path;
  return path.replace(/^\\\\\?\\/, "").replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
}

export const samePath = (a: string, b: string) => comparablePath(a) === comparablePath(b);

/** Whether the path is `base` or somewhere under it. */
export function isInside(path: string, base: string) {
  const [inner, outer] = [comparablePath(path), comparablePath(base).replace(/\/$/, "")];
  return inner === outer || inner.startsWith(`${outer}/`);
}

/** What the files under a directory add up to, links not followed: `du` for a machine without one. */
export async function treeBytes(dir: string): Promise<number> {
  let total = 0;
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    // A file can go while the walk runs; it then counts for nothing.
    if (entry.isDirectory()) total += await treeBytes(path).catch(() => 0);
    else total += await lstat(path).then((s) => s.size, () => 0);
  }
  return total;
}

/** The path with forward slashes, which bash, Bun and Node all take on Windows. */
export const slashed = (path: string) => (isWindowsPath(path) ? path.replaceAll("\\", "/") : path);

/** Joins onto a path of whichever machine it belongs to: a sandbox's path stays a Linux one on a Windows runner. */
export const joinOn = (base: string, ...parts: string[]) => (base.startsWith("/") ? posix.join(base, ...parts) : join(base, ...parts));

/** A file that asks the Windows supervisor to end the runner and itself. */
export const runnerStopPath = () => join(dirname(runnerLogPath()), "runner.stop");

/** Where the installed runner writes its log. */
export function runnerLogPath() {
  if (isWindows) return join(process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"), "projecthub-factory", "runner.log");
  if (isLinux) return join(process.env.XDG_STATE_HOME ?? join(homedir(), ".local/state"), "projecthub-factory/runner.log");
  return join(homedir(), "Library/Logs/projecthub-factory/runner.log");
}
