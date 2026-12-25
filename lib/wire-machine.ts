import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { CONFIG_PATH } from "./config";
import { REPORT_SERVER } from "./factory";
import type { JobHost } from "./host";
import { samePath } from "./platform";
import { commandText, programPath, readRelease } from "./release";
import { json, reportServer, SHIM_DIR, withMachineHooks, type Json } from "./target-wiring";

// How a machine that clones its own repositories (factory.cloneReposInto) reports on them while the
// repositories commit nothing: the hooks and the factory-report server sit in the user's own Claude
// Code setup, as they do in a sandbox. The hooks then run in every session on the machine, so
// hooks/report.ts asks `reportsHere` first and sends nothing about any other project.

/** Claude Code's user files: under CLAUDE_CONFIG_DIR when that is set, else in the home directory. */
export const claudeFiles = (env: Readonly<Record<string, string | undefined>> = process.env, home = homedir()) =>
  env.CLAUDE_CONFIG_DIR
    ? { settings: join(env.CLAUDE_CONFIG_DIR, "settings.json"), state: join(env.CLAUDE_CONFIG_DIR, ".claude.json"), shim: join(home, SHIM_DIR, "report.ts") }
    : { settings: join(home, ".claude", "settings.json"), state: join(home, ".claude.json"), shim: join(home, SHIM_DIR, "report.ts") };

const readJson = (path: string): Json => (existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as Json) : {});

/** Replaces the file in one step, since a session may read it at any moment; a link stays one, and the file keeps its mode. */
function replaceFile(path: string, text: string) {
  const real = existsSync(path) ? realpathSync(path) : path;
  const mode = existsSync(real) ? statSync(real).mode & 0o777 : 0o600;
  mkdirSync(dirname(real), { recursive: true });
  const next = `${real}.factory-next`;
  writeFileSync(next, text, { mode });
  chmodSync(next, mode);
  renameSync(next, real);
}

/**
 * Adds the hooks and the server to the user's Claude Code setup, beside what is there, and says what
 * it changed. A file it cannot read is an error and stays as it is. Claude Code keeps rewriting its
 * state file, so the server goes in through its own CLI.
 */
export async function wireMachine(host: JobHost, files = claudeFiles(), program = readRelease() ? programPath() : undefined): Promise<string[]> {
  if (!existsSync(files.shim)) throw new Error(`${files.shim} is missing; run ${commandText("install", "install-runner.ts")}`);
  const changed: string[] = [];
  const settings = readJson(files.settings);
  const wired = json(withMachineHooks(settings, program));
  if (wired !== json(settings)) {
    replaceFile(files.settings, wired);
    changed.push(files.settings);
  }
  const server = { type: "stdio", ...(program === undefined ? reportServer() : { command: program, args: ["mcp"] }), env: { FACTORY_REPORTER: "hook" } };
  const there = (readJson(files.state).mcpServers as Record<string, Partial<typeof server>> | undefined)?.[REPORT_SERVER];
  const same = there && there.command === server.command && JSON.stringify(there.args) === JSON.stringify(server.args) && there.env?.FACTORY_REPORTER === "hook";
  if (!same) {
    const claude = (...args: string[]) => host.run("claude", ["mcp", ...args], { timeoutMs: 60_000 });
    if (there) await claude("remove", "--scope", "user", REPORT_SERVER);
    await claude("add-json", "--scope", "user", REPORT_SERVER, JSON.stringify(server));
    changed.push(files.state);
  }
  return changed;
}

/**
 * Whether the machine's own hooks speak for a session: it is in a checkout this machine works in,
 * `repos` being factory.repos, or a worktree of one, and the repository does not commit the hooks
 * itself, since those report then.
 */
export function reportsHere({ mainRoot, toplevel }: { mainRoot?: string; toplevel?: string }, repos: readonly string[]) {
  if (!mainRoot || !repos.some((path) => samePath(path, mainRoot) || (existsSync(path) && samePath(realpathSync.native(path), mainRoot)))) return false;
  return !commitsHooks(toplevel ?? mainRoot);
}

/** Whether the checkout holds the hooks scripts/install-target.ts writes, which start with `bun`. */
export function commitsHooks(checkout: string) {
  const committed = join(checkout, ".claude", "settings.json");
  return existsSync(committed) && /(?:hooks|projecthub-factory[\\/]bin)[\\/]report\.ts/.test(readFileSync(committed, "utf8"));
}

/** Adds the checkout to factory.repos in this machine's config, which holds secrets and stays owner-only. */
export function addToConfig(target: string, configPath = CONFIG_PATH) {
  const config = readJson(configPath);
  const factory = (config.factory as Json | undefined) ?? {};
  const repos = (factory.repos as string[] | undefined) ?? [];
  if (repos.some((path) => samePath(path, target))) return;
  replaceFile(configPath, json({ ...config, factory: { ...factory, repos: [...repos, target] } }));
}

/** T3 starts threads only in a project it knows. The CLI fails for a path in none, and also when T3 isn't there at all. */
export async function addT3Project(target: string, host: JobHost) {
  const t3 = (...args: string[]) => host.run(host.t3, args, { timeoutMs: 30_000 });
  await t3("thread", "list", "--project", target, "--json").catch(() => t3("project", "add", target));
}
