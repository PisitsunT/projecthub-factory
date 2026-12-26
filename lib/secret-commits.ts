import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { SECRET_ENV } from "./evidence";
import { readIngestTarget } from "./outbox";
import { parseRecipe, RECIPE_PATH, UNMERGED_RECIPE_PATH } from "./recipe";
import { addedInLog, findSecrets, type KnownSecret, type SecretFinding } from "./secret-scan";

// The secrets in a branch's own commits, looked for where the agent works: only there are the
// repo's secret values known, as environment variables. Every commit counts, not the final diff,
// since a secret taken out again is still in the history a push sends.

const run = promisify(execFile);
const MAX_LOG = 512 * 1024 * 1024;

/** A job branch's own commits: on no branch of origin but the factory's, whether pushed yet or not. */
export const BRANCH_COMMITS = ["HEAD", "--not", "--exclude=origin/factory/*", "--remotes=origin"];

/** Throws when git can't list them, which is never the same as finding nothing. */
export async function secretsInCommits(top: string, range: readonly string[], known: readonly KnownSecret[]): Promise<SecretFinding[]> {
  // The user's own git settings must not change what is read; --cc shows of a merge only what it adds itself.
  const args = ["-c", "core.quotePath=false", "log", "--format=commit %H", "-p", "--cc", "-U0", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", "--src-prefix=a/", "--dst-prefix=b/", ...range, "--"];
  const { stdout } = await run("git", ["-C", top, ...args], { maxBuffer: MAX_LOG, timeout: 120_000 });
  return findSecrets(addedInLog(stdout), known);
}

/** The env var names the repo's recipe lists, from the worktree or, while it is only on its PR, from the sandbox's copy. */
export function recipeEnvNames(top: string): string[] {
  const path = [join(top, RECIPE_PATH), UNMERGED_RECIPE_PATH].find((p) => existsSync(p));
  const parsed = path ? parseRecipe(readFileSync(path, "utf8")) : null;
  return parsed?.ok ? (parsed.recipe.env ?? []).map((e) => e.name) : [];
}

/** The secrets this process can see: the named variables, the usual ones and the ingest secret. */
export function knownSecrets(envNames: readonly string[], env: Readonly<Record<string, string | undefined>> = process.env): KnownSecret[] {
  const named = [...new Set([...envNames, ...SECRET_ENV])].flatMap((name) => (env[name] ? [{ name, value: env[name] }] : []));
  const ingest = readIngestTarget()?.secret;
  return ingest ? [...named, { name: "this machine's report key", value: ingest }] : named;
}
