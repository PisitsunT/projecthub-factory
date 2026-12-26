import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { installedT3, isLinux, isWindows, t3Places } from "../lib/platform";

// The programs a machine needs before it can run jobs, for scripts/setup-machine.ts: which are
// missing, and the commands that install them. Each is its maker's own installer. What needs the
// administrator's password on Linux, or a window on a Mac, is left to whoever sits there.

export type Tool = {
  name: string;
  present: () => boolean;
  /** Command lines that install it without a question; none when a person has to. */
  install: string[];
  /** What to do when that isn't possible or didn't work. */
  byHand: string;
};

const LOCAL_BIN = join(homedir(), ".local", "bin");

/** Runs the program for its exit code; a `.cmd` is not a program to Windows, so those are looked up as files. */
export const works = (command: string, ...args: string[]) => spawnSync(command, args, { stdio: "ignore", windowsHide: true, timeout: 60_000 }).status === 0;

const onPath = (command: string) => works(command, "--version");

/** The package manager's command for git and gh on this Linux, or undefined for one this doesn't know. */
function linuxPackages(...names: string[]) {
  const managers: [program: string, command: string][] = [
    ["apt-get", "apt-get install -y"],
    ["dnf", "dnf install -y"],
    ["zypper", "zypper install -y"],
    ["pacman", "pacman -S --noconfirm"],
  ];
  const found = managers.find(([program]) => onPath(program));
  if (!found) return undefined;
  // Arch names it for what it is.
  const packages = names.map((name) => (name === "gh" && found[0] === "pacman" ? "github-cli" : name));
  return `${process.getuid?.() === 0 ? "" : "sudo "}${found[1]} ${packages.join(" ")}`;
}

const winget = (id: string) => `winget install --exact --id ${id} --source winget --silent --accept-package-agreements --accept-source-agreements`;

export function tools(): Tool[] {
  const brew = !isWindows && !isLinux && onPath("brew");
  const packaged = (name: "git" | "gh", id: string, site: string, mac: string): Pick<Tool, "install" | "byHand"> => {
    if (isWindows) return { install: [winget(id)], byHand: `Install it from ${site}` };
    if (isLinux) return { install: [], byHand: linuxPackages(name) ?? `Install it from ${site}` };
    return { install: brew ? [`brew install ${name}`] : [], byHand: mac };
  };
  return [
    { name: "git", present: () => onPath("git"), ...packaged("git", "Git.Git", "https://git-scm.com/downloads", "xcode-select --install") },
    { name: "GitHub CLI", present: () => onPath("gh"), ...packaged("gh", "GitHub.cli", "https://cli.github.com", "Install it from https://cli.github.com") },
    {
      name: "Claude Code",
      present: () => onPath("claude"),
      install: [isWindows ? "irm https://claude.ai/install.ps1 | iex" : "curl -fsSL https://claude.ai/install.sh | bash"],
      byHand: "Install it from https://claude.com/claude-code",
    },
    {
      name: "T3 Code",
      present: () => Boolean(process.env.T3CODE_CLI_PATH ?? installedT3()) || (!isWindows && onPath("t3")),
      install: [isWindows ? "irm https://t3.codes/install.ps1 | iex" : "curl -fsSL https://t3.codes/install.sh | sh"],
      byHand: "Install it from https://t3.codes",
    },
  ];
}

/** Runs a command line of `tools` with this terminal; false when it failed. */
export const runLine = (line: string) =>
  (isWindows
    ? spawnSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", line], { stdio: "inherit" })
    : spawnSync("/bin/sh", ["-c", line], { stdio: "inherit" })
  ).status === 0;

const powershell = (script: string, env: Record<string, string> = {}) =>
  spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `$ErrorActionPreference = 'Stop'; ${script}`], { encoding: "utf8", windowsHide: true, env: { ...process.env, ...env } });

/** Lets this process, and what it starts, find what was installed a moment ago: installers change the PATH of later terminals only. */
export function refreshPath() {
  const saved = isWindows ? (powershell("[Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User')").stdout ?? "").trim().split(";") : [];
  const usual = isWindows ? [] : ["/opt/homebrew/bin", "/usr/local/bin"].filter((dir) => existsSync(dir));
  const now = (process.env.PATH ?? "").split(delimiter);
  const known = new Set(now.map((dir) => (isWindows ? dir.toLowerCase() : dir)));
  const added = [...saved, ...usual, ...t3Places().map((path) => join(path, ".."))].filter((dir) => dir && !known.has(isWindows ? dir.toLowerCase() : dir));
  process.env.PATH = [...now, ...added].filter(Boolean).join(delimiter);
}

/**
 * Claude Code's installer for Windows leaves its folder off the PATH, where neither T3 nor the
 * runner would find it. Adds it to the user's own PATH, keeping what is there as it is written; true
 * when it did.
 */
export function keepClaudeOnPath(): boolean {
  if (!isWindows || !existsSync(join(LOCAL_BIN, "claude.exe"))) return false;
  const { status, stdout } = powershell(
    `$all = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User')
    if (($all -split ';' | ForEach-Object { $_.TrimEnd('\\') }) -contains $env:MF_DIR) { exit 0 }
    $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $true)
    $path = [string]$key.GetValue('Path', '', 'DoNotExpandEnvironmentNames')
    $key.SetValue('Path', ($path.TrimEnd(';') + ';' + $env:MF_DIR).TrimStart(';'), 'ExpandString')
    # Tells open programs that the environment changed.
    [Environment]::SetEnvironmentVariable('PROJECTHUB_FACTORY_SETUP', $null, 'User')
    'added'`,
    { MF_DIR: LOCAL_BIN },
  );
  return status === 0 && stdout.trim() === "added";
}
