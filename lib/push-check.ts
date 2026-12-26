import type { JobHost } from "./host";
import { joinOn, slashed } from "./platform";
import { programPath, readRelease, RUNNER_ROOT } from "./release";

// The git hook that refuses to push a secret on a factory branch (hooks/secrets.ts). It sits in the
// clone's own hooks folder, which its worktrees share, and is never committed. A person's pushes of
// their own branches from the same clone go through untouched.

const MARK = "# Written by projecthub-factory: looks for secrets before a factory branch is pushed.";

/** `command` is a shell command line, quoted already. */
export const pushHook = (command: string) => `#!/bin/sh
${MARK}
refs=$(cat)
case "$refs" in
  *refs/heads/factory/* | *refs/heads/factory-salvage/*) ;;
  *) exit 0 ;;
esac
printf '%s\\n' "$refs" | ${command} --pre-push && exit 0
echo "factory-secrets: the push was refused" >&2
exit 1
`;

const quoted = (path: string) => `"${slashed(path)}"`;

/** The scanner as this machine starts it, by full path: git may run the hook without the user's PATH. */
export const localScanner = () => (readRelease() ? `${quoted(programPath())} secrets` : `${quoted(process.execPath)} ${quoted(joinOn(RUNNER_ROOT, "hooks/secrets.ts"))}`);

export type PushCheck = "installed" | "current" | { skipped: string };

/**
 * Puts the hook in a clone, or brings an earlier one up to date. A clone with hooks of its own
 * keeps them: a core.hooksPath may serve every repository on the machine, and someone's pre-push is theirs.
 */
export async function installPushCheck(host: JobHost, checkout: string, command: string): Promise<PushCheck> {
  const git = async (...args: string[]) => (await host.run("git", ["-C", checkout, ...args], { timeoutMs: 30_000 })).stdout.trim();
  // git config exits 1 for a setting that isn't there.
  if (await git("config", "--get", "core.hooksPath").catch(() => "")) return { skipped: "its git hooks live elsewhere (core.hooksPath)" };
  const path = joinOn(await git("rev-parse", "--path-format=absolute", "--git-common-dir"), "hooks", "pre-push");
  const wanted = pushHook(command);
  const there = await host.readFile(path);
  if (there === wanted) return "current";
  if (there !== null && !there.includes(MARK)) return { skipped: "it has a pre-push hook of its own" };
  await host.writeFile(path, wanted);
  await host.run("bash", ["-c", 'chmod 755 "$1"', "bash", slashed(path)], { timeoutMs: 30_000 });
  return "installed";
}

/** Before a job starts: a clone the hook can't go into still launches, since factory-verify and the look before a merge remain. */
export async function checkPushes(host: JobHost, repo: string, checkout: string, command: string, log: (event: string, detail: Record<string, unknown>) => void) {
  try {
    const result = await installPushCheck(host, checkout, command);
    if (typeof result === "object") log("push-check:skipped", { repo, reason: result.skipped });
  } catch (error) {
    log("push-check:failed", { repo, error: error instanceof Error ? error.message.split("\n")[0] : String(error) });
  }
}
