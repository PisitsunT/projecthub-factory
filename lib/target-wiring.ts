import { REPORT_SERVER, REPORT_STAGE_TOOL } from "./factory";
import { joinOn, slashed } from "./platform";

// How a target repo reaches a factory checkout: Claude Code hooks, the factory-report MCP server.
// Pure, so the installer and the sandbox launch wire the same way from different factory roots.
//
// What a repo commits names no checkout, since each teammate keeps theirs somewhere else: it runs
// the shims in the user's home, and every machine's shims load that machine's own checkout.

export type Json = Record<string, unknown>;
type HookEntry = {
  matcher?: string;
  hooks: { type: string; command: string; async?: boolean; timeout?: number }[];
};

/** Where a machine keeps its shims, under the home directory. */
export const SHIM_DIR = ".config/projecthub-factory/bin";

const fileIn = (root: string, entry: string) => slashed(joinOn(root, entry));

/** By path shape, not pathToFileURL: a Windows runner writes a sandbox's Linux paths too. */
function moduleUrl(path: string) {
  const escaped = encodeURI(path).replaceAll("#", "%23").replaceAll("?", "%3F");
  return `file://${path.startsWith("/") ? "" : "/"}${escaped}`;
}

const shim = (path: string) => `// Written by projecthub-factory's install scripts; it loads this machine's checkout.\nawait import(${JSON.stringify(moduleUrl(path))});\n`;

/** The shims for a factory checkout, by file name in SHIM_DIR. */
export const shimFiles = (root: string): Record<string, string> => ({
  "report.ts": shim(fileIn(root, "hooks/report.ts")),
  "factory-report.ts": shim(fileIn(root, "mcp/factory-report.ts")),
});

// $HOME expands in sh, Git Bash and PowerShell alike, whichever Claude Code runs hooks with.
const reporterCommand = (root?: string) => `bun "${root === undefined ? `$HOME/${SHIM_DIR}/report.ts` : fileIn(root, "hooks/report.ts")}"`;

/** Ours, per event, in order. PostToolUse takes every tool so the reporter can send usage snapshots. */
function hooksFor(command: string): Record<string, HookEntry[]> {
  const reporter = { type: "command", command, async: true, timeout: 20 };
  return {
    SessionStart: [{ hooks: [reporter] }],
    PreToolUse: [{ matcher: "Agent", hooks: [reporter] }],
    PostToolUse: [{ hooks: [reporter] }],
    SubagentStop: [{ hooks: [reporter] }],
    Stop: [{ hooks: [reporter] }],
    SessionEnd: [{ hooks: [reporter] }],
  };
}

/** hooks/budget.ts counts as ours so rewiring a repo from before the cap was removed drops it. */
const isOurs = (entry: HookEntry) => entry.hooks?.some((hook) => /(?:hooks|projecthub-factory[\\/]bin)[\\/](?:report|budget)\.ts|projecthub-factory[\\/]bin[\\/]factory-runner/.test(hook.command ?? ""));

function withReporter(settings: Json, command: string): Json {
  const hooks = { ...((settings.hooks as Record<string, HookEntry[]>) ?? {}) };
  for (const [event, ours] of Object.entries(hooksFor(command))) {
    hooks[event] = [...(hooks[event] ?? []).filter((entry) => !isOurs(entry)), ...ours];
  }
  const permissions = (settings.permissions as Json) ?? {};
  const allow = new Set([...((permissions.allow as string[]) ?? []), REPORT_STAGE_TOOL]);
  return { ...settings, permissions: { ...permissions, allow: [...allow] }, hooks };
}

/** The settings with our hooks in place of any earlier ones: through the shims, or straight to the checkout at `root`. */
export function withHooks(settings: Json, root?: string): Json {
  const enabled = new Set([...((settings.enabledMcpjsonServers as string[]) ?? []), REPORT_SERVER]);
  return withReporter({ ...settings, enabledMcpjsonServers: [...enabled] }, reporterCommand(root));
}

/** Tells hooks/report.ts that it runs from a machine's own settings, so in every project there. */
export const MACHINE_FLAG = "--machine";

/**
 * A person's own settings with our hooks, for repositories that commit none. It approves no
 * .mcp.json server by name: there, any project on the machine could bring one called factory-report.
 * With the factory-runner program at `program` they start that, so the machine needs no Bun.
 */
export const withMachineHooks = (settings: Json, program?: string): Json =>
  withReporter(settings, `${program === undefined ? reporterCommand() : `"${slashed(program)}" report`} ${MACHINE_FLAG}`);

// An MCP server starts without a shell, so Bun finds the home directory itself.
const SHIM_SERVER = `await import(require("node:url").pathToFileURL(require("node:path").join(require("node:os").homedir(), "${SHIM_DIR}/factory-report.ts")).href)`;

export const reportServer = (root?: string) => ({ command: "bun", args: root === undefined ? ["-e", SHIM_SERVER] : [fileIn(root, "mcp/factory-report.ts")] });

/** Claude Code's hooks report its stages, so its server only validates. */
export function withServer(mcp: Json, root?: string): Json {
  return { ...mcp, mcpServers: { ...((mcp.mcpServers as Json) ?? {}), [REPORT_SERVER]: { ...reportServer(root), env: { FACTORY_REPORTER: "hook" } } } };
}

/** The factory checkouts a repo's committed wiring points at, read from its settings and .mcp.json text; wiring through the shims names none. */
export function wiredRoots(...files: (string | null)[]) {
  const roots = new Set<string>();
  for (const text of files) {
    for (const match of (text ?? "").matchAll(/(\/[^"\s]*?)\/(?:hooks\/(?:report|budget)|mcp\/factory-report)\.ts/g)) roots.add(match[1]!);
  }
  return [...roots];
}

export const json = (value: Json) => `${JSON.stringify(value, null, 2)}\n`;
