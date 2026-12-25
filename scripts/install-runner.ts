import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { loadConfig } from "../lib/config";
import { identify } from "../lib/machine-id";
import { isLinux, isWindows, runnerLogPath } from "../lib/platform";
import { commandText, RUNNER_ROOT, startCommand } from "../lib/release";
import { installRunnerLinux } from "./install-runner-linux";
import { installRunnerWindows } from "./install-runner-windows";
import { writeShims } from "./write-file";

// Installs the runner as a launchd LaunchAgent: started at login, restarted when it exits, logging
// to ~/Library/Logs/projecthub-factory/runner.log. Re-running with nothing changed leaves it alone.
// On Windows scripts/install-runner-windows.ts does the same with Task Scheduler, and on Linux
// scripts/install-runner-linux.ts with systemd.
//   bun scripts/install-runner.ts [--uninstall | --restart [--if-installed] | --dry-run]

export const LABEL = "com.projecthub-factory.runner";
const root = RUNNER_ROOT;
const plistPath = join(homedir(), "Library/LaunchAgents", `${LABEL}.plist`);
const logPath = runnerLogPath();
const domain = `gui/${userInfo().uid}`;

const which = (bin: string) => execFileSync("/usr/bin/which", [bin], { encoding: "utf8" }).trim();
const launchctl = (...args: string[]) => execFileSync("/bin/launchctl", args, { encoding: "utf8", stdio: "pipe" });
const loaded = () => {
  try {
    launchctl("print", `${domain}/${LABEL}`);
    return true;
  } catch {
    return false;
  }
};

/** Which machine this is on the panel's Machines page, and whether its runner can sign in there; a config that can't be read doesn't fail the install. */
async function printMachineId() {
  try {
    const { factory, machineKey } = loadConfig();
    const { id, name } = await identify(factory.machineId);
    console.log(`machine ID ${id} (${name})`);
    if (!machineKey) console.log("It has no key, so its runner stops at once. Run: " + commandText("connect", "connect-machine.ts"));
  } catch (error) {
    console.log(`machine ID unknown: ${error instanceof Error ? error.message : String(error)}`);
  }
}

if (isWindows || isLinux) {
  try {
    await (isWindows ? installRunnerWindows : installRunnerLinux)(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
  if (!["--uninstall", "--dry-run"].some((flag) => process.argv.includes(flag))) await printMachineId();
  process.exit(0);
}

if (process.argv.includes("--uninstall")) {
  if (loaded()) launchctl("bootout", `${domain}/${LABEL}`);
  console.log(`unloaded  ${LABEL}; ${plistPath} left in place`);
  process.exit(0);
}

const escape = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const start = startCommand("run", "runner/index.ts");
const startArguments = start.map((part) => `<string>${escape(part)}</string>`).join("");
// One that runs another copy of the factory is not this program's to restart.
if (process.argv.includes("--if-installed") && !(loaded() && existsSync(plistPath) && readFileSync(plistPath, "utf8").includes(startArguments))) {
  console.log(`absent    ${LABEL}`);
  process.exit(0);
}

const optional = (bin: string) => {
  try {
    return [which(bin)];
  } catch {
    return [];
  }
};
// launchd starts with a bare PATH, so carry the directories of every tool the runner and a repo's checks call.
const tools = [start[0]!, which("git"), ...["gh", "node", "claude"].flatMap(optional)];
// T3 exports its CLI path only to sessions it starts; the daemon gets it from here.
// T3 installs its launcher at ~/.t3/bin/t3 and puts it on the login shell's PATH; launchd has neither.
const t3 = process.env.T3CODE_CLI_PATH ?? [join(homedir(), ".t3/bin/t3")].find(existsSync) ?? which("t3");
const path = [...new Set([...tools.map(dirname), "/usr/bin", "/bin", "/usr/sbin", "/sbin"])].join(":");
const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>${startArguments}</array>
  <key>WorkingDirectory</key><string>${escape(root)}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>${escape(path)}</string>
    <key>HOME</key><string>${escape(homedir())}</string>
    <key>T3CODE_CLI_PATH</key><string>${escape(t3)}</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>${escape(logPath)}</string>
  <key>StandardErrorPath</key><string>${escape(logPath)}</string>
</dict>
</plist>
`;

if (process.argv.includes("--dry-run")) {
  console.log(plist);
  process.exit(0);
}

writeShims(root);
mkdirSync(dirname(plistPath), { recursive: true });
mkdirSync(dirname(logPath), { recursive: true });
const changed = process.argv.includes("--restart") || !existsSync(plistPath) || readFileSync(plistPath, "utf8") !== plist;
if (changed) writeFileSync(plistPath, plist);
if (changed && loaded()) {
  launchctl("bootout", `${domain}/${LABEL}`);
  // bootout returns before the old process is gone; bootstrap fails until it is.
  for (let i = 0; i < 50 && loaded(); i++) execFileSync("/bin/sleep", ["0.2"]);
}
const wasLoaded = loaded();
if (changed || !wasLoaded) launchctl("bootstrap", domain, plistPath);
console.log(`${changed ? "installed" : wasLoaded ? "unchanged" : "loaded"} ${LABEL}; log ${logPath}`);
await printMachineId();
