import type { RepoSettingsRow } from "../db/schema";
import type { RepoName } from "../lib/github/app";
import { github } from "../lib/github/pulls";
import { ensureAwake, WakeDeferredError } from "../lib/host";
import { factoryPlaybook, jobExecution } from "../lib/playbook";
import { fixMessage, troubleNames, type Trouble } from "../lib/pr-fix-message";
import type { Job } from "../lib/sources/types";
import { runnerEventId } from "../lib/stages";
import { api } from "./api";
import { postEvent } from "./ingest-client";
import { withLogs } from "./main-ci";
import { threads } from "./threads";

// Sends a PR in stage pr back to its thread when its head has failed checks or, in a repo that
// requires Bugbot, open medium or high findings. The PR check calls it before the merge decisions,
// so a PR that goes back is not announced as ready for review first. The panel claims the round: one
// per head, only while the job is in pr, and no more than the repo allows. Where nothing can be sent
// (no rounds left, the thread is gone, no room to wake its sandbox) the PR stays in pr and the merge
// decision hands it over as before.

async function troubleAt(job: Job, head: string, bugbot: boolean): Promise<Trouble | null> {
  const { failed, bugbot: review } = await github.headTrouble(job.repo as RepoName, head);
  const findings = bugbot && review.state === "reviewed" ? (await github.bugbotFindings(job.pr_url!)).filter((f) => !f.resolved && f.severity !== "low").length : 0;
  return failed.length > 0 || findings > 0 ? { failed, findings } : null;
}

/** Whether the PR went back to its thread. */
export async function sendBackToFix(job: Job, head: string, repo: Pick<RepoSettingsRow, "fix_rounds" | "require_bugbot"> | undefined): Promise<boolean> {
  const rounds = repo?.fix_rounds ?? 0;
  if (job.fix_rounds.length >= rounds || job.fix_rounds.some((r) => r.head === head)) return false;
  const trouble = await troubleAt(job, head, repo!.require_bugbot);
  if (!trouble) return false;

  const host = await ensureAwake(job).catch((error: unknown) => {
    if (error instanceof WakeDeferredError) return null;
    throw error;
  });
  if (!host || (await threads.state(job.t3_thread_id, host)) === "gone") return false;
  const why = troubleNames(trouble);
  const round = await api("jobs.claimFix", { id: job.id, head, why });
  if (round === null) return false;
  try {
    const failed = trouble.failed.length > 0 ? await withLogs(job.repo as RepoName, trouble.failed, await github.workflowRuns(job.repo as RepoName, head)) : [];
    const message = fixMessage({ key: job.key, prUrl: job.pr_url!, head, playbook: factoryPlaybook(jobExecution(job)), team: Boolean(job.agent_team), round, rounds, trouble: { ...trouble, failed } });
    await threads.send(job.t3_thread_id!, message, host);
  } catch (error) {
    await api("jobs.releaseFix", { id: job.id, head });
    throw error;
  }
  // The thread has the message now; if this event fails, its own reports still move the board.
  await postEvent({
    eventId: runnerEventId("checks", job.external_id, job.attempt, head),
    sessionId: job.session_id ?? runnerEventId("checks", job.external_id),
    at: Date.now(),
    kind: "stage",
    stage: "implementing",
    // An event's summary holds 500 characters.
    summary: `Fix round ${round} of ${rounds}: ${job.pr_url} is not green (${why.join(", ")}).`.slice(0, 500),
    jobKey: job.key,
  });
  return true;
}
