import { execFile } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { promisify } from "node:util";
import { isLinux, isWindows, runnerStopPath } from "../lib/platform";
import { startCommand } from "../lib/release";
import { LABEL, plistPath, TASK, taskArguments, UNIT, unitPath } from "../lib/runner-service";
import { forbidInTest } from "../lib/test-mode";

// How the runner removes its own service when the Machines page asks. `factory-runner uninstall`
// stops the service first and then removes it, which from in here would end this process half way:
// the service would stay and start again at the next sign-in. So this removes it first, tells the
// panel while it still can, and stops last.

export type Host = {
  system: "windows" | "linux" | "macos";
  /** Whether the service runs this process. One started by hand only stops, and leaves any service alone. */
  isService: boolean;
  /** Resolves to what it printed. */
  run: (command: string, args: string[]) => Promise<string>;
  removeFile: (path: string) => void;
  /** Has the Windows supervisor end the runner and itself; when only the runner ends, it starts another. */
  stopSupervisor: () => void;
  /** Ends this process once its work is done. */
  exit: () => void;
};

async function removeService({ system, run, removeFile }: Host): Promise<string> {
  switch (system) {
    case "windows":
      // Task Scheduler lets a running task finish after its registration is gone. One that starts another copy of the factory stays.
      return run("powershell.exe", [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'; Get-ScheduledTask | Where-Object { $_.TaskName -eq $env:MF_TASK -and $_.TaskPath -eq '\\' -and $_.Actions[0].Arguments -eq $env:MF_ARGUMENTS } | ForEach-Object { $_ | Unregister-ScheduledTask -Confirm:$false; 'removed' }`,
      ]).then((said) => (said.trim() === "removed" ? "removed" : "another copy's"));
    case "linux":
      // Without --now, which would end this process here.
      await run("systemctl", ["--user", "disable", UNIT]);
      removeFile(unitPath());
      return "removed";
    case "macos":
      removeFile(plistPath());
      return "removed";
  }
}

async function stopService({ system, run, stopSupervisor }: Host) {
  switch (system) {
    case "windows":
      return stopSupervisor();
    case "linux":
      // Queued with systemd, which then ends this process and, being asked to, starts no other.
      return run("systemctl", ["--user", "--no-block", "stop", UNIT]);
    case "macos":
      return run("/bin/launchctl", ["bootout", `gui/${userInfo().uid}/${LABEL}`]);
  }
}

/** Fails without stopping anything when the service can't be removed, so the next heartbeat can try again. */
export async function uninstallSelf(host: Host, tellPanel: () => Promise<unknown>) {
  const service = host.isService ? await removeService(host) : "none";
  // The service is gone by now, so a panel out of reach must not keep the runner going.
  const told = await tellPanel().then(
    () => true,
    () => false,
  );
  if (host.isService) await stopService(host);
  else host.exit();
  return { service, told };
}

const inUnit = () => {
  try {
    return readFileSync("/proc/self/cgroup", "utf8").includes(`/${UNIT}`);
  } catch {
    return false;
  }
};

export function thisHost(exit: () => void): Host {
  const env = { ...process.env, MF_TASK: TASK, MF_ARGUMENTS: taskArguments(startCommand("supervise", "runner/supervise.ts")) };
  return {
    system: isWindows ? "windows" : isLinux ? "linux" : "macos",
    // The supervisor starts the runner with a channel; launchd names the job it runs in the environment.
    isService: isWindows ? process.send !== undefined : isLinux ? inUnit() : process.env.XPC_SERVICE_NAME === LABEL,
    run: async (command, args) => {
      forbidInTest("this machine's runner service");
      return (await promisify(execFile)(command, args, { env, windowsHide: true, timeout: 120_000 })).stdout;
    },
    removeFile: (path) => {
      forbidInTest("this machine's runner service");
      rmSync(path, { force: true });
    },
    stopSupervisor: () => {
      forbidInTest("this machine's runner service");
      writeFileSync(runnerStopPath(), "");
    },
    exit,
  };
}
