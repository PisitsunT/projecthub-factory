import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { posix } from "node:path";
import { failureReason } from "../lib/exec";
import { runnerLogPath } from "../lib/platform";
import { RUNNER_ROOT, startCommand } from "../lib/release";
import { writeShims } from "./write-file";

// The Linux half of scripts/install-runner.ts, for a server as much as a desktop: a systemd user
// service that starts with the machine, whether or not anyone is signed in, restarts the runner when
// it exits and appends to ~/.local/state/projecthub-factory/runner.log.
//   bun scripts/install-runner.ts [--uninstall | --restart [--if-installed] | --dry-run]

const { dirname, join } = posix;
const UNIT ="projecthub-factory-runner.service";

export type UnitPaths = { start: readonly string[]; root: string; path: string; t3: string; log: string };

/** systemd expands % everywhere, and reads \ and " inside quotes. */
const literal = (value: string) => value.replaceAll("%", "%%");
const quoted = (value: string) => `"${literal(value).replace(/["\\]/g, "\\$&")}"`;
/** A command line also expands $. */
const argument = (value: string) => quoted(value).replaceAll("$", "$$$$");

export const runnerUnit = ({ start, root, path, t3, log }: UnitPaths) => `[Unit]
Description=ProjectHub factory runner
StartLimitIntervalSec=0

[Service]
ExecStart=${start.map(argument).join(" ")}
WorkingDirectory=${literal(root)}
Environment=${quoted(`PATH=${path}`)}
Environment=${quoted(`T3CODE_CLI_PATH=${t3}`)}
Restart=always
RestartSec=10
TimeoutStopSec=30
StandardOutput=append:${literal(log)}
StandardError=append:${literal(log)}

[Install]
WantedBy=default.target
`;

const which = (bin: string) => {
  try {
    return execFileSync("/bin/sh", ["-c", 'command -v "$1"', "sh", bin], { encoding: "utf8" }).trim() || undefined;
  } catch {
    return undefined;
  }
};
const needed = (bin: string) => {
  const found = which(bin);
  if (!found) throw new Error(`${bin} is not on your PATH`);
  return found;
};

export function installRunnerLinux(args: readonly string[]) {
  const root = RUNNER_ROOT;
  const unitPath = join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "systemd/user", UNIT);
  const log = runnerLogPath();
  // A shell without a full login, such as one from su, lacks the variable systemctl finds the user's systemd by.
  const env = { ...process.env, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR ?? `/run/user/${userInfo().uid}` };
  const systemctl = (...rest: string[]) => execFileSync("systemctl", ["--user", ...rest], { encoding: "utf8", stdio: "pipe", env }).trim();
  const active = () => {
    try {
      systemctl("is-active", "--quiet", UNIT);
      return true;
    } catch {
      return false;
    }
  };

  if (args.includes("--uninstall")) {
    const present = existsSync(unitPath);
    if (present) {
      systemctl("disable", "--now", UNIT);
      rmSync(unitPath);
      systemctl("daemon-reload");
    }
    console.log(`${present ? "removed  " : "absent   "} ${UNIT}`);
    return;
  }
  const start = startCommand("run", "runner/index.ts");
  // One that runs another copy of the factory is not this program's to restart.
  if (args.includes("--if-installed") && !(existsSync(unitPath) && readFileSync(unitPath, "utf8").includes(start.map(argument).join(" ")))) return console.log(`absent    ${UNIT}`);

  // The service starts with a bare PATH, so carry the directories of the tools the runner and a repo's checks call.
  const tools = [start[0]!, needed("git"), which("gh"), which("node"), which("claude")].filter((tool) => tool !== undefined);
  // T3 installs its launcher at ~/.t3/bin/t3 and puts it on the login shell's PATH only.
  const t3 = process.env.T3CODE_CLI_PATH ?? [join(homedir(), ".t3/bin/t3")].find(existsSync) ?? needed("t3");
  const path = [...new Set([...tools.map(dirname), "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"])].join(":");
  const unit = runnerUnit({ start, root, path, t3, log });
  if (args.includes("--dry-run")) return console.log(unit);

  try {
    systemctl("show-environment");
  } catch (error) {
    throw new Error(`systemd doesn't answer for this user, so the runner can't be installed as a service. Sign in over SSH as this user rather than with su or sudo. ${failureReason(error)}`);
  }
  writeShims(root);
  mkdirSync(dirname(unitPath), { recursive: true });
  mkdirSync(dirname(log), { recursive: true });
  const changed = !existsSync(unitPath) || readFileSync(unitPath, "utf8") !== unit;
  if (changed) {
    writeFileSync(unitPath, unit);
    systemctl("daemon-reload");
  }
  const wasActive = active();
  systemctl("enable", UNIT);
  const restart = args.includes("--restart");
  if (changed || !wasActive || restart) systemctl("restart", UNIT);
  console.log(`${changed ? "installed" : wasActive && !restart ? "unchanged" : "started"}${UNIT}; log ${log}`);

  // Without lingering, systemd ends the user's services when their last session closes.
  // By number, since Bun takes the user's name from $USER, which not every shell sets.
  const uid = String(userInfo().uid);
  const loginctl = (...rest: string[]) => execFileSync("loginctl", rest, { encoding: "utf8", stdio: "pipe", env }).trim();
  try {
    if (loginctl("show-user", uid, "--property=Linger", "--value") !== "yes") loginctl("enable-linger", uid);
  } catch {
    console.log(`the runner stops when you sign out, and doesn't start with the machine, until you run: sudo loginctl enable-linger ${uid}`);
  }
}
