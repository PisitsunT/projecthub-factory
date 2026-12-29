import { homedir } from "node:os";
import { join } from "node:path";

// What the background service is called on each system. scripts/install-runner*.ts put it there and
// take it away from a terminal; runner/uninstall.ts takes it away from inside the runner.

/** launchd's label. */
export const LABEL = "com.projecthub-factory.runner";
export const plistPath = () => join(homedir(), "Library/LaunchAgents", `${LABEL}.plist`);

/** Task Scheduler's task, in its root folder. */
export const TASK = "projecthub-factory-runner";

/** systemd's user unit. */
export const UNIT = "projecthub-factory-runner.service";
export const unitPath = () => join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "systemd/user", UNIT);

/** The arguments of the task's program, conhost, for the command that starts the supervisor. */
export const taskArguments = (start: readonly string[]) => `--headless ${start.map((part) => `"${part}"`).join(" ")}`;
