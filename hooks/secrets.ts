import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { promisify } from "node:util";
import { BRANCH_COMMITS, knownSecrets, recipeEnvNames, secretsInCommits } from "../lib/secret-commits";
import { describeFindings, type SecretFinding } from "../lib/secret-scan";

// Looks for secrets in the commits of a job's branch, and refuses the push that would send them.
//
//   bun <factory root>/hooks/secrets.ts                 the branch's own commits, pushed or not
//   bun <factory root>/hooks/secrets.ts --pre-push      as git's pre-push hook, which names them on stdin
//   ... --env NAME,NAME                                 more variables whose values are secret
//
// Exits 0 when it found none, 1 when it found one, and 2 when it couldn't look, which git's hook
// takes as a refusal too. It names the place and the kind, never the text. lib/push-check.ts installs the hook.

const say = (line: string) => process.stderr.write(`factory-secrets: ${line}\n`);
const args = process.argv.slice(2);
/** A job's branch, or a subagent's leftover commits that a cleanup saves (lib/worktrees.ts). */
const FACTORY_REF = /^refs\/heads\/factory(?:-salvage)?\//;
const NONE = /^0+$/;

/** What each pushed factory branch would send that origin has not. Another branch, a tag and a deletion are not looked at. */
const pushedRanges = (stdin: string) =>
  stdin
    .split("\n")
    .map((line) => line.trim().split(/\s+/))
    .filter(([, sha, ref]) => sha && ref && FACTORY_REF.test(ref) && !NONE.test(sha))
    .map(([, sha]) => [sha!, "--not", "--remotes=origin"]);

async function main() {
  const ranges = args.includes("--pre-push") ? pushedRanges(readFileSync(0, "utf8")) : [BRANCH_COMMITS];
  if (ranges.length === 0) return 0;
  const top = (await promisify(execFile)("git", ["rev-parse", "--show-toplevel"])).stdout.trim();
  const extra = args.includes("--env") ? (args[args.indexOf("--env") + 1] ?? "").split(",").filter(Boolean) : [];
  const known = knownSecrets([...recipeEnvNames(top), ...extra]);
  const found: SecretFinding[] = [];
  for (const range of ranges) found.push(...(await secretsInCommits(top, range, known)));
  if (found.length === 0) return 0;
  say(`found ${describeFindings(found, 20)}`);
  say("Take it out of the commits that add it, not in a new commit on top, and read it from an environment variable. If one of these commits is on GitHub already, the secret must also be replaced where it was issued.");
  return 1;
}

process.exit(
  await main().catch((error: unknown) => {
    say(`couldn't look for secrets: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`);
    return 2;
  }),
);
