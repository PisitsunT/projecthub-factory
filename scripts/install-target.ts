import { chmodSync, existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { CONFIG_PATH } from "../lib/config";
import { isWindows, samePath } from "../lib/platform";
import { json, withHooks, withServer, type Json } from "../lib/target-wiring";
import { write, writeShims } from "./write-file";

// Wires a target repo to the factory: hooks, the factory-report MCP server, the playbook. The repo's
// files work on every teammate's machine; this machine's shims, written here too, point at this checkout.
// Re-running converges on the same files and merges with what the repo already has.

const root = resolve(import.meta.dirname, "..");

const readJson = (path: string): Json =>
  existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as Json) : {};

const target = process.argv[2];
if (!target || !existsSync(join(target, ".git"))) {
  console.error("usage: bun scripts/install-target.ts <path to a git repo>");
  process.exit(1);
}

// Cleanup walks the repos listed in the config; the file holds secrets, so it stays owner-only.
const configPath = CONFIG_PATH;
const config = readJson(configPath);
const factory = (config.factory as Json | undefined) ?? {};
// Git and T3 print a Windows path in full, so a short one (C:\PROGRA~1) would never match theirs.
const repo = isWindows ? realpathSync.native(target) : resolve(target);
if (!existsSync(configPath)) {
  console.log(`skipped   factory.repos: ${configPath} does not exist yet; add ${repo} there by hand`);
} else if (!((factory.repos as string[] | undefined) ?? []).some((path) => samePath(path, repo))) {
  factory.repos = [...((factory.repos as string[] | undefined) ?? []), repo];
  writeFileSync(configPath, json({ ...config, factory }));
  chmodSync(configPath, 0o600);
  console.log(`added     ${repo} to factory.repos in ${configPath}`);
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
