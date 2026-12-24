import { chmodSync, existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { CONFIG_PATH } from "../lib/config";
import { failureReason } from "../lib/exec";
import { localHost } from "../lib/host";
import { isWindows, samePath } from "../lib/platform";
import { json, withHooks, withServer, type Json } from "../lib/target-wiring";
import { write, writeShims } from "./write-file";

// Wires a target repo to the factory: hooks, the factory-report MCP server, the playbook. The repo's
// files work on every teammate's machine; this machine's shims, written here too, point at this checkout.
// Re-running converges on the same files and merges with what the repo already has.

const root = resolve(import.meta.dirname, "..");

const readJson = (path: string): Json =>
  existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as Json) : {};

const given = process.argv[2];
if (!given || !existsSync(join(given, ".git"))) {
  console.error("usage: bun scripts/install-target.ts <path to a git repo>");
  process.exit(1);
}
// A full path: on Windows, Bun's recursive mkdir fails on an existing `..\repo`. Git and T3 also
// print a Windows path in full, so a short one (C:\PROGRA~1) would never match theirs.
const target = isWindows ? realpathSync.native(given) : resolve(given);

// Cleanup walks the repos listed in the config; the file holds secrets, so it stays owner-only.
const configPath = CONFIG_PATH;
const config = readJson(configPath);
const factory = (config.factory as Json | undefined) ?? {};
if (!existsSync(configPath)) {
  console.log(`skipped   factory.repos: ${configPath} does not exist yet; add ${target} there by hand`);
} else if (!((factory.repos as string[] | undefined) ?? []).some((path) => samePath(path, target))) {
  factory.repos = [...((factory.repos as string[] | undefined) ?? []), target];
  writeFileSync(configPath, json({ ...config, factory }));
  chmodSync(configPath, 0o600);
  console.log(`added     ${target} to factory.repos in ${configPath}`);
}

const settingsPath = join(target, ".claude/settings.json");
write(settingsPath, json(withHooks(readJson(settingsPath))));
const mcpPath = join(target, ".mcp.json");
write(mcpPath, json(withServer(readJson(mcpPath))));
writeShims(root);
write(
  join(target, ".agents/playbooks/factory.md"),
  readFileSync(join(root, "playbooks/factory.md"), "utf8"),
);

// T3 starts threads only in a project it knows. The CLI fails for a path in none, and also when T3 isn't there at all.
const t3 = (...args: string[]) => localHost.run(localHost.t3, args, { timeoutMs: 30_000 });
try {
  await t3("thread", "list", "--project", target, "--json");
  console.log(`unchanged ${target} is a T3 project`);
} catch {
  try {
    await t3("project", "add", target);
    console.log(`added     ${target} to T3's projects`);
  } catch (error) {
    console.log(`skipped   T3 project: ${failureReason(error)}\n          run it by hand before starting a job: t3 project add "${target}"`);
  }
}

// Claude Code puts isolated subagents in .claude/worktrees/; linting them breaks the repo's lint.
const eslintConfig = ["eslint.config.mjs", "eslint.config.js", "eslint.config.ts"]
  .map((name) => join(target, name))
  .find(existsSync);
if (eslintConfig) {
  const text = readFileSync(eslintConfig, "utf8");
  if (text.includes(".claude/")) console.log(`unchanged ${eslintConfig}`);
  else if (text.includes("globalIgnores([")) write(eslintConfig, text.replace("globalIgnores([", 'globalIgnores([\n    ".claude/**",'));
  else console.log(`skipped   ${eslintConfig}: add ".claude/**" to its ignores by hand`);
}
