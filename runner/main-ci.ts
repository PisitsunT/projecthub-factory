import type { FailedCheck, MainCiDetail } from "../lib/ci-intake";
import { distinctChecks, logExcerpt } from "../lib/ci-task";
import type { RepoName } from "../lib/github/app";
import { github, type WorkflowRun } from "../lib/github/pulls";
import { api } from "./api";
import { config } from "./config";

// A check suite finished red on a repo's base branch: the webhook recorded main_ci_failed with the
// commit. This reads what failed, checks the commit is still the branch's tip, runs the failed
// GitHub Actions jobs once more, and has the panel file the task when they fail again
// (lib/runner-api/ci.ts decides the rest from its database). It stops at the first guard that
// applies and says which, so the intent's result shows why nothing was filed.
//
// Nothing here remembers the rerun: a run's attempt number on GitHub says whether it had one. While
// one is going the try fails, so the intent stays open and its next try looks again.

/** What the handler asks GitHub; regressions swap in a fake. */
export const ciDeps: {
  tip: (repo: RepoName, branch: string) => Promise<string | null>;
  failed: (repo: RepoName, sha: string, branch: string) => Promise<{ checks: string; failed: FailedCheck[] }>;
  runs: (repo: RepoName, sha: string) => Promise<WorkflowRun[]>;
  rerun: (repo: RepoName, run: number) => Promise<boolean>;
  log: (repo: RepoName, run: number, check: string) => Promise<string | null>;
  commit: (repo: RepoName, sha: string) => Promise<{ author: string | null; message: string }>;
  now: () => Date;
} = {
  tip: (repo, branch) => github.branchTip(repo, branch),
  failed: (repo, sha, branch) => github.failedChecks(repo, sha, { baseRef: branch }),
  runs: (repo, sha) => github.workflowRuns(repo, sha),
  rerun: (repo, run) => github.rerunFailed(repo, run),
  log: (repo, run, check) => github.failedJobLog(repo, run, check),
  commit: (repo, sha) => github.commitInfo(repo, sha),
  now: () => new Date(),
};

export async function mainCiFailed({ repo, sha, branch }: MainCiDetail) {
  const row = (await api("repos.read")).find((r) => r.repo.toLowerCase() === repo.toLowerCase());
  if (!row?.enabled) return { repo, skipped: "the repo is not registered or is disabled" };
  if (row.ci_intake === "off") return { repo: row.repo, skipped: "intake is off for this repo" };
  const name = row.repo as RepoName;
  const waiting = (why: string) => new Error(`${row.repo}@${sha.slice(0, 7)}: ${why}`);

  // Pushes that came after this one fix or replace it; their own suites report on them.
  const tip = await ciDeps.tip(name, branch);
  if (tip !== sha) return { repo: row.repo, skipped: tip === null ? `${branch} does not exist` : `${branch} has moved past this commit` };

  // Before the checks, which don't show a job as failed while it runs again.
  const runs = await ciDeps.runs(name, sha);
  if (runs.some((r) => r.attempt > 1 && !r.completed)) throw waiting("the failed jobs are still running again");

  const { checks, failed } = await ciDeps.failed(name, sha, branch);
  // GitHub may list a finished suite's runs a moment late; the intent's next try reads them again.
  if (checks === "pending") throw waiting("checks are still pending");
  if (failed.length === 0) {
    return { repo: row.repo, skipped: checks === "success" && runs.some((r) => r.attempt > 1) ? "the failed jobs passed when run again" : "no failed check to file (none, or none the base branch requires)" };
  }

  const behind = runs.filter((r) => failed.some((c) => c.suite != null && c.suite === r.suite));
  const input = { repo: row.repo, sha, branch, failed, reran: behind.some((r) => r.attempt > 1), maxPerDay: config.factory.ciIntake.maxPerDay, at: ciDeps.now() };
  if (behind.length > 0) {
    // Asked first: a rerun nobody would act on wastes CI, and one of the factory's own merge would hide the failure its watch reverts on.
    const asked = await api("ci.file", { ...input, dry: true });
    if ("skipped" in asked) return { repo: row.repo, ci: asked };
  }
  const once = config.factory.ciIntake.rerun ? behind.filter((r) => r.attempt === 1) : [];
  if (once.length > 0) {
    if (once.some((r) => !r.completed)) throw waiting("its workflow is still running");
    const started: number[] = [];
    for (const run of once) if (await ciDeps.rerun(name, run.id)) started.push(run.id);
    if (started.length > 0) throw waiting(`running the failed jobs again (${started.join(", ")})`);
    // GitHub won't run any of them again, so what failed stands.
  }

  const [{ author, message }, logged] = await Promise.all([ciDeps.commit(name, sha), withLogs(name, failed, behind)]);
  return { repo: row.repo, ci: await api("ci.file", { ...input, failed: logged, author, message }) };
}

/** Logs a task quotes at most; it has room for about as many. */
const LOGS_READ = 3;

/** The failed checks, the first few with the end of their job's log. A log that can't be read is left out: the task has the check's link. */
export async function withLogs(repo: RepoName, failed: readonly FailedCheck[], behind: readonly WorkflowRun[]): Promise<FailedCheck[]> {
  if (!config.factory.ciIntake.logs) return [...failed];
  const runOf = (c: FailedCheck) => (c.suite == null ? undefined : behind.find((r) => r.suite === c.suite));
  const read = distinctChecks(failed).filter(runOf).slice(0, LOGS_READ);
  return Promise.all(
    failed.map(async (c) => {
      if (!read.includes(c)) return c;
      const raw = await ciDeps.log(repo, runOf(c)!.id, c.name).catch(() => null);
      return { ...c, log: raw === null ? null : logExcerpt(raw) };
    }),
  );
}
