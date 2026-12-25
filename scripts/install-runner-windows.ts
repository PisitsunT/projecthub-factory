import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { runnerLogPath, runnerStopPath } from "../lib/platform";
import { RUNNER_ROOT, startCommand } from "../lib/release";
import { writeShims } from "./write-file";

// The Windows half of scripts/install-runner.ts: a Task Scheduler task that starts runner/supervise.ts
// when this user logs on, in their session, since T3 and the git and gh sign-ins live there. The
// supervisor restarts the runner and writes %LOCALAPPDATA%\projecthub-factory\runner.log.
//   bun scripts/install-runner.ts [--uninstall | --restart [--if-installed] | --dry-run]

const TASK = "projecthub-factory-runner";
/** Longer than the supervisor gives the runner before it kills it. */
const STOP_WAIT_MS = 30_000;
const root = RUNNER_ROOT;

const task = {
  // conhost gives the supervisor a console without a window; children share it, so none opens one.
  execute: join(process.env.SystemRoot ?? "C:\\Windows", "System32", "conhost.exe"),
  arguments: `--headless ${startCommand("supervise", "runner/supervise.ts").map((part) => `"${part}"`).join(" ")}`,
  directory: root,
};

/** Values go through the environment, so no path is ever read as PowerShell. */
const powershell = (script: string) =>
  execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'; ${script}`], {
    encoding: "utf8",
    windowsHide: true,
    env: { ...process.env, MF_TASK: TASK, MF_EXECUTE: task.execute, MF_ARGUMENTS: task.arguments, MF_DIRECTORY: task.directory },
  }).trim();

type Registered = { state: string; execute: string; arguments: string; directory: string };

function registered(): Registered | undefined {
  const out = powershell(`
    $t = Get-ScheduledTask | Where-Object { $_.TaskName -eq $env:MF_TASK -and $_.TaskPath -eq '\\' }
    if ($t) { $a = $t.Actions[0]; [ordered]@{ state = "$($t.State)"; execute = $a.Execute; arguments = $a.Arguments; directory = $a.WorkingDirectory } | ConvertTo-Json -Compress }`);
  return out ? (JSON.parse(out) as Registered) : undefined;
}

/** Asks the supervisor to end the runner, and ends the task when it does not answer. */
async function stop() {
  writeFileSync(runnerStopPath(), "");
  const deadline = Date.now() + STOP_WAIT_MS;
  while (registered()?.state === "Running") {
    if (Date.now() > deadline) {
      console.log(`${TASK} did not stop in ${STOP_WAIT_MS / 1000} s; ending the task`);
      powershell("Stop-ScheduledTask -TaskName $env:MF_TASK");
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  rmSync(runnerStopPath(), { force: true });
}

export async function installRunnerWindows(args: readonly string[]) {
  if (args.includes("--dry-run")) return console.log(JSON.stringify({ task: TASK, ...task, log: runnerLogPath() }, null, 2));
  mkdirSync(dirname(runnerLogPath()), { recursive: true });
  const before = registered();
  if (args.includes("--uninstall")) {
    if (before?.state === "Running") await stop();
    if (before) powershell("Unregister-ScheduledTask -TaskName $env:MF_TASK -Confirm:$false");
    console.log(before ? `removed   ${TASK}` : `absent    ${TASK}`);
    return;
  }

  if (args.includes("--if-installed") && before?.arguments !== task.arguments) return console.log(`absent    ${TASK}`);

  writeShims(root);
  const changed = !before || args.includes("--restart") || before.execute !== task.execute || before.arguments !== task.arguments || before.directory !== task.directory;
  if (changed) {
    if (before?.state === "Running") await stop();
    powershell(`
      $me = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
      $action = New-ScheduledTaskAction -Execute $env:MF_EXECUTE -Argument $env:MF_ARGUMENTS -WorkingDirectory $env:MF_DIRECTORY
      $trigger = New-ScheduledTaskTrigger -AtLogOn -User $me
      $principal = New-ScheduledTaskPrincipal -UserId $me -LogonType Interactive -RunLevel Limited
      $settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable
      Register-ScheduledTask -TaskName $env:MF_TASK -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null`);
  }
  const wasRunning = !changed && before?.state === "Running";
  if (!wasRunning) powershell("Start-ScheduledTask -TaskName $env:MF_TASK");
  console.log(`${changed ? "installed" : wasRunning ? "unchanged" : "started"} ${TASK}; log ${runnerLogPath()}`);
}
