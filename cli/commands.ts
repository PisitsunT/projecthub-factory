// What factory-runner can do, each by the entry point that does it from a checkout. scripts/build-runner.ts
// bundles these files; cli/main.ts runs the one asked for.

type Command = { entry: string; args?: readonly string[]; help?: string };

export const COMMANDS = {
  setup: { entry: "scripts/setup-machine.ts", help: "setup [--panel <url>] [--yes] set this machine up, or finish it" },
  connect: { entry: "scripts/connect-machine.ts", help: "connect [--panel <url>]       give this machine its key" },
  "add-repo": { entry: "scripts/add-repo.ts", help: "add-repo <folder>             work in this clone of a repository" },
  install: { entry: "scripts/install-runner.ts", help: "install [--dry-run]           start the runner now and with this machine" },
  restart: { entry: "scripts/install-runner.ts", args: ["--restart"], help: "restart                       restart the runner" },
  uninstall: { entry: "scripts/install-runner.ts", args: ["--uninstall"], help: "uninstall                     stop the runner and remove its service" },
  "repo-secret": { entry: "scripts/repo-secret.ts", help: "repo-secret <owner/name> <NAME> [--remove]  save a secret a repository's checks need, or remove it" },
  "sandbox-image": { entry: "scripts/sandbox-image.ts", help: "sandbox-image                 build the image Modal sandboxes start from" },
  verify: { entry: "hooks/verify.ts", help: "verify                        run a repository's checks on its commit" },
  secrets: { entry: "hooks/secrets.ts", help: "secrets                       look for secrets in a factory branch's commits" },
  // What the services, the hooks and Claude Code start.
  run: { entry: "runner/index.ts" },
  supervise: { entry: "runner/supervise.ts" },
  report: { entry: "hooks/report.ts" },
  mcp: { entry: "mcp/factory-report.ts" },
} as const satisfies Record<string, Command>;

export const isCommand = (name: string): name is keyof typeof COMMANDS => Object.hasOwn(COMMANDS, name);

export const USAGE = [
  "usage: factory-runner <command>",
  "",
  ...Object.values<Command>(COMMANDS).flatMap(({ help }) => (help ? [`  ${help}`] : [])),
  "  update [--no-restart]         install the latest release and restart the runner",
  "  version                       say which release this is",
].join("\n");
