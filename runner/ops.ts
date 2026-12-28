import type { JobRow, RunRow } from "../db/schema";
import { STAGES, type Usage } from "../lib/events";
import { allSources, parseJob, parseJobs, sourceFor } from "../lib/sources";
import { parseJobId, SOURCE_SHAPES } from "../lib/sources/shapes";
import { SourceGoneError, type Job, type JobDraft, type JobId, type JobSource, type SourceAdapter } from "../lib/sources/types";
import { canTransition, IN_FLIGHT, runnerEventId } from "../lib/stages";
import { subagentTranscripts, sumUsage, transcriptPathFor } from "../lib/transcript";
import { checkoutRepo, cleanupRepo, cleanupSubagentWorktrees } from "../lib/worktrees";
import { github } from "../lib/github/pulls";
import { conflictMessage } from "../lib/conflicts";
import { attemptBranch, isJobKey, isMcpSession } from "../lib/factory";
import { ownerNoteSection } from "../lib/inbox";
import { nudgeMessage, watch } from "../lib/watchdog";
import { agentTeamSection, factoryPlaybook, jobExecution, kindSection } from "../lib/playbook";
import { isTracked } from "../lib/harness";
import { readHarnesses } from "../lib/t3-state";
import { resolveExecution, resolveHarness, type HarnessChoice } from "../lib/settings";
import type { Execution } from "../lib/execution";
import type { QuietMinutes } from "../lib/repo-definition";
import type { TicketRecord } from "../lib/ticket-overrides";
import { NO_PREFS } from "../lib/personal-registry";
import { routeRepo, type Registry } from "../lib/repositories";
import { ensureAwake, HostGoneError, hosts, isHibernated, WakeDeferredError, type JobHost } from "../lib/host";
import { modalHost } from "../lib/modal-host";
import { isBoxRef } from "../lib/box-job";
import { boxHostFor } from "./box";
import { requestedStop } from "../lib/stop";
import { isStopped } from "../lib/binding";
import "./sources";
import { api } from "./api";
import { config } from "./config";
import { thisMachine } from "./heartbeat";
import { leaseSlot, teardownSandbox } from "./lifecycle";
import { confirmStops, stopDelivered } from "./stops";
import { postEvent } from "./ingest-client";
import { recordCodexUsage } from "./codex-usage";
import { sendBackToFix } from "./pr-fixes";

export { ingestClient, postEvent } from "./ingest-client";
import { threads } from "./threads";
import { qaBlock, resumeMessage } from "../lib/resume";

// The factory's deterministic work. The runner calls these from webhook intents, its timer and
// its startup reconcile; every one of them is idempotent, so calling one twice changes nothing.
// Each acts only on this machine's jobs: another machine's thread, worktree and transcripts are
// out of reach here, so its own runner watches, bills, writes back and stops them.

export { config, IN_FLIGHT, threads };

hosts.sandbox = (sandboxId) => (isBoxRef(sandboxId) ? boxHostFor(sandboxId) : modalHost(sandboxId));

const STOPPABLE = STAGES.filter((stage) => canTransition(stage, "failed", "stop"));

/**
 * Follows every factory PR: a merged one moves its job to merged, and one that conflicts with
 * its base branch while its job sits in pr sends the thread back to merge it in. One that doesn't
 * conflict but isn't green goes back too, as often as its repo allows (runner/pr-fixes.ts). The conflict is handled
 * once per PR head, so a pass never repeats the request while the thread works on it. Each PR is
 * checked on its own: one that fails (an uninstalled repo, a bad URL, a GitHub hiccup) is reported
 * and the next timer pass retries it, while the rest of this pass goes on. A job no machine holds,
 * such as a resume waiting for a fresh thread, has no thread to send back, but its merge counts.
 */
export async function checkPullRequests({ only }: { only?: readonly string[] } = {}) {
  const open = parseJobs(await api("jobs.find", { held: "mine or free", set: ["pr_url"], not_merged_stage: true, keys: only }));
  const repos = open.some((job) => job.stage === "pr" && job.machine_id !== null) ? await api("repos.read") : [];
  const conflicts: string[] = [];
  const fixing: string[] = [];
  const errors: { key: string; prUrl: string; error: string }[] = [];
  const each = async (key: string, prUrl: string, step: () => Promise<void>) =>
    step().catch((error: unknown) => void errors.push({ key, prUrl, error: error instanceof Error ? error.message : String(error) }));

  for (const job of open) {
    await each(job.key, job.pr_url!, async () => {
      const pr = await github.pullRequest(job.pr_url!);
      if (pr.state === "open" && pr.mergeable === "conflicting" && job.stage === "pr" && job.machine_id !== null) {
        if (await sendBackForConflict(job, pr.headSha, pr.baseRef)) conflicts.push(job.key);
        return;
      }
      if (pr.state === "open" && job.stage === "pr" && job.machine_id !== null) {
        if (await sendBackToFix(job, pr.headSha, repos.find((r) => r.repo === job.repo))) fixing.push(job.key);
        return;
      }
      if (pr.state === "merged") await postMerged(job.key, job.pr_url!, job.session_id ?? runnerEventId("merged", job.external_id));
    });
  }

  for (const run of (await api("runs.unclaimed")).filter((r) => !only || only.includes(r.job_key!))) {
    await each(run.job_key!, run.pr_url!, async () => {
      if ((await github.pullRequest(run.pr_url!)).state === "merged") await postMerged(run.job_key!, run.pr_url!, run.session_id);
    });
  }
  return { conflicts, ...(fixing.length > 0 && { fixing }), errors };
}

/** A merge goes in as a stage event, so the run, the job, the timeline and the write-back all follow it. */
export async function postMerged(jobKey: string, prUrl: string, sessionId: string) {
  await postEvent({
    eventId: runnerEventId("merged", prUrl, sessionId),
    sessionId,
    at: Date.now(),
    kind: "stage",
    stage: "merged",
    summary: `Merged ${prUrl}`,
    prUrl,
    jobKey,
  });
}

async function sendBackForConflict(job: Job, head: string, base: string) {
  // Handled already: checked before a hibernated job is woken for it.
  if (job.conflict_head === head) return false;
  // Ask T3 first: a CLI error then fails this PR's check before anything is claimed.
  const host = await ensureAwake(job).catch((error: unknown) => {
    if (error instanceof WakeDeferredError) return null;
    throw error;
  });
  if (!host) return false;
  const thread = await threads.state(job.t3_thread_id, host);
  if (!(await api("jobs.claimConflict", { id: job.id, head }))) return false;
  const release = () => api("jobs.patch", { id: job.id, set: { conflict_head: job.conflict_head } });

  const now = Date.now();
  const eventId = runnerEventId("conflict", job.external_id, head);
  const sessionId = job.session_id ?? runnerEventId("conflict", job.external_id);
  try {
    if (thread === "gone") {
      await postEvent({
        eventId,
        sessionId,
        at: now,
        kind: "stage",
        stage: "failed",
        summary: `${job.pr_url} conflicts with ${base} and its T3 thread is gone.`,
        jobKey: job.key,
      });
      return true;
    }
    await threads.send(job.t3_thread_id!, conflictMessage(job.key, job.pr_url!, factoryPlaybook(jobExecution(job)), base, Boolean(job.agent_team)), host);
  } catch (error) {
    await release();
    throw error;
  }
  // The thread has the message now; if this event fails, its own reports still move the board.
  await postEvent({
    eventId,
    sessionId,
    at: now,
    kind: "stage",
    stage: "implementing",
    summary: `${job.pr_url} conflicts with ${base}; the thread is merging ${base} into the branch.`,
    jobKey: job.key,
  });
  return true;
}

const threadAlive = async (threadId: string | null, host: JobHost) => (await threads.state(threadId, host)) !== "gone";

/**
 * Hands answers to waiting questions back to the run that asked. The reply ids are claimed in
 * the database before anything is sent, so a replayed or concurrent pass never delivers twice.
 */
export async function resumeAnswered() {
  const waiting = parseJobs(await api("jobs.find", { held: "mine", stages: ["waiting"] }));
  const resumed: string[] = [];
  for (const job of waiting) {
    const source = sourceFor(job.source);
    const plan = await source.replies(job);
    if (plan.kind === "wait") continue;

    const now = new Date();
    if (plan.kind === "close") {
      const closed = runnerEventId("closed", plan.state);
      await api("jobs.patch", {
        id: job.id,
        expect: { stage: "waiting" },
        set: {
          stage: "failed",
          stage_at: now,
          stage_summary: `Moved to ${plan.state} in ${SOURCE_SHAPES[job.source].label} while waiting; not resumed.`,
          question: null,
          resume_context: null,
          stage_event_id: closed,
          synced_event_id: closed,
          updated_at: now,
        },
      });
      resumed.push(`${job.key}:closed`);
      continue;
    }

    const replyIds = plan.replies.map((r) => r.id);
    const host = await ensureAwake(job).catch((error: unknown) => {
      if (error instanceof WakeDeferredError) return null;
      throw error;
    });
    if (!host) {
      resumed.push(`${job.key}:wake-deferred`);
      continue;
    }
    const alive = await threadAlive(job.t3_thread_id, host);
    // A fresh thread launches in a fresh sandbox, so the dead one's sandbox, snapshot and slot go
    // first, as they are now: a wake replaced the snapshot with a sandbox and a slot.
    if (!alive) {
      const [current] = await api("jobs.find", { ids: [job.id] });
      if (current) await teardownSandbox(current);
    }
    // A dead thread is unlinked in the same update that claims the replies, so the relaunch
    // cannot be lost to a later failure in this pass.
    const relaunch = alive ? undefined : qaBlock(plan.question, plan.answer);
    if (!(await api("jobs.claimReplies", { id: job.id, replyIds, answer: plan.answer, at: now, relaunch }))) continue;

    if (alive) {
      try {
        await threads.send(job.t3_thread_id!, await withLocalImages(job, resumeMessage(source.describe(job), plan.question, plan.answer, factoryPlaybook(jobExecution(job)))), host);
      } catch (error) {
        await api("jobs.patch", { id: job.id, set: { delivered_reply_ids: job.delivered_reply_ids, answered_at: job.answered_at, answer: job.answer } });
        throw error;
      }
    }

    const summary = alive
      ? "Answer received; the thread resumes from triage."
      : "Answer received; a fresh thread will pick it up.";
    await postEvent({
      eventId: runnerEventId("resume", job.external_id, replyIds.join(",")),
      sessionId: job.session_id ?? runnerEventId("resume", job.external_id),
      at: now.getTime(),
      kind: "stage",
      stage: "queued",
      summary,
      answer: plan.answer.slice(0, 4000),
      jobKey: job.key,
    });
    await source.acknowledgeReplies(job, replyIds);
    resumed.push(`${job.key}:${alive ? "sent" : "relaunch"}`);
  }
  return resumed;
}

/** Nudges stuck runs once, then fails them; see lib/watchdog.ts for when a run counts as stuck. */
export async function watchdog() {
  const working = await api("jobs.working");
  const actions: string[] = [];
  const drivers = harnessDrivers();
  for (const { job, lastEventAt } of working) {
    // Only pr and waiting jobs hibernate; looking must never wake one.
    if (isHibernated(job)) continue;
    const now = new Date();
    const host = hosts.forJob(job);
    const action = watch(
      {
        stage: job.stage,
        lastEventAt: lastEventAt ?? job.updated_at,
        nudgedAt: job.nudged_at,
        nudgedStage: job.nudged_stage,
        thread: await threads.state(job.t3_thread_id, host),
        tracked: jobTracked(job, drivers),
        quietMinutes: job.quiet_minutes?.[job.stage],
        now,
      },
      config.factory,
    );
    if (action.kind === "ok") continue;
    if (action.kind === "reset") {
      await api("jobs.patch", { id: job.id, set: { nudged_at: null, nudged_stage: null } });
      continue;
    }
    if (action.kind === "nudge") {
      const claimed = await api("jobs.patch", {
        id: job.id,
        expect: { stage: job.stage },
        differs: { nudged_stage: job.stage },
        set: { nudged_at: now, nudged_stage: job.stage, updated_at: now },
      });
      if (!claimed) continue;
      try {
        await threads.send(job.t3_thread_id!, nudgeMessage(job.key, job.stage, action.idleMinutes, factoryPlaybook(jobExecution(job))), host);
      } catch (error) {
        await api("jobs.patch", { id: job.id, set: { nudged_at: job.nudged_at, nudged_stage: job.nudged_stage } });
        throw error;
      }
      actions.push(`${job.key}:nudged`);
      continue;
    }
    if (await watchdogFail(job, action.reason, now)) actions.push(`${job.key}:failed`);
  }
  return actions;
}

/** Each harness instance's driver. Tracking depends on the driver, not the instance id: a renamed Claude Code instance still reports. */
export function harnessDrivers() {
  try {
    return new Map(readHarnesses().map((h) => [h.id, h.driver]));
  } catch {
    // Unknown instances fall back to their id, which equals the driver for T3's default instances.
    return new Map<string, string>();
  }
}

export const jobTracked = (job: Pick<JobRow, "provider">, drivers: ReadonlyMap<string, string>) =>
  isTracked(drivers.get(job.provider ?? config.factory.provider) ?? job.provider ?? config.factory.provider);

/** Fails the stage this pass looked at, so a report that landed since then wins; false when one did. */
export async function watchdogFail(job: Pick<JobRow, "id" | "key" | "external_id" | "attempt" | "stage" | "stage_event_id" | "session_id">, reason: string, now = new Date()) {
  const eventId = runnerEventId("watchdog", job.external_id, job.attempt, job.stage_event_id ?? job.stage);
  const summary = `Watchdog stopped this run: ${reason}.`;
  const failed = await api("jobs.patch", {
    id: job.id as JobId,
    expect: { stage: job.stage, stage_event_id: job.stage_event_id },
    set: { stage: "failed", stage_at: now, stage_summary: summary, question: null, stage_event_id: eventId, updated_at: now },
  });
  if (!failed) return false;
  await postEvent({
    eventId,
    sessionId: job.session_id ?? runnerEventId("watchdog", job.external_id),
    at: now.getTime(),
    kind: "stage",
    stage: "failed",
    summary,
    jobKey: job.key,
  });
  return true;
}

/**
 * Rebuilds usage from transcripts for factory runs whose numbers fell behind, such as a run
 * interrupted before its Stop hook. It goes through the same greatest() projection as every
 * usage event, keyed on the totals, so replays and live updates cannot double count. A Codex run
 * (`mcp:` session) is read from its rollouts instead, every pass, since nothing else reports it. A
 * run whose sandbox is gone has no transcripts left to read; it is skipped and the rest go on.
 */
export async function reconcileUsage({ only }: { only?: string[] } = {}) {
  const recent = await api("runs.recent", { keys: only });
  const fixed: string[] = [];
  for (const { run, sandbox_id, sandbox_snapshot, stage } of recent) {
    // A hibernated job's transcripts are in its snapshot; its thread is settled, so nothing is behind.
    if (isHibernated({ key: run.job_key!, sandbox_id, sandbox_snapshot })) continue;
    // A box's transcripts sit under its own home, not where reconcile looks; its hooks report usage as the run goes.
    if (isBoxRef(sandbox_id)) continue;
    try {
      const host = hosts.forJob({ key: run.job_key!, sandbox_id });
      // A merged or failed job's thread is done, so its subagents are settled.
      const final = stage === "merged" || stage === "failed";
      if (await (isMcpSession(run.session_id) ? recordCodexUsage(run, host, { final }) : reconcileRun(run, host))) fixed.push(run.job_key!);
    } catch (error) {
      if (!(error instanceof HostGoneError)) throw error;
      console.log(JSON.stringify({ at: new Date().toISOString(), event: "reconcile:skipped", key: run.job_key, session: run.session_id, reason: error.message }));
    }
  }
  return fixed;
}

/** Posts the run's usage when its transcripts are ahead of the board; true when it did. */
async function reconcileRun(run: RunRow, host: JobHost) {
  const path = transcriptPathFor(run);
  const transcript = path ? await host.readFile(path) : null;
  if (!path || transcript === null) return false;
  const usage = sumUsage(transcript);
  if (usage.model === "unknown") return false;
  const subagents = await subagentTranscripts(path, run.session_id, host);
  const rows = await api("runs.agents", run.session_id);
  const lags = (u: Usage, row: { input_tokens: number; output_tokens: number; cache_read_tokens: number; cache_write_tokens: number } | undefined) =>
    !row ||
    u.input > row.input_tokens ||
    u.output > row.output_tokens ||
    u.cacheRead > row.cache_read_tokens ||
    u.cacheWrite > row.cache_write_tokens;
  const behind = lags(usage, run) || subagents.some((s) => lags(s.usage, rows.find((r) => r.agent_id === s.agentId)));
  if (!behind) return false;
  const fingerprint = [usage, ...subagents.map((s) => s.usage)]
    .map((u) => `${u.input}.${u.output}.${u.cacheRead}.${u.cacheWrite}`)
    .join(":");
  await postEvent({
    eventId: `reconcile:${run.session_id}:${fingerprint}`,
    sessionId: run.session_id,
    // The transcript's own last write, so the watchdog never mistakes a reconcile for activity.
    at: Math.min(Math.floor(await host.mtimeMs(path)), run.last_event_at.getTime()),
    kind: "usage",
    usage,
    agents: subagents,
    transcriptPath: path,
  });
  return true;
}

/**
 * Reports each job's new stage to its source. A job no machine holds can still move, as when its PR
 * merges, so every machine that may run it writes it back; source writes are keyed on the stage
 * event, so two machines writing the same one converge.
 */
export async function writeBack({ only }: { only?: readonly string[] } = {}) {
  // A stop is written back once it is confirmed or marked unconfirmed, not while it is on its way.
  const pending = parseJobs(await api("jobs.find", { held: "mine or free", is: ["unsynced", "notStopping"], keys: only }));
  const synced: string[] = [];
  const gaveUp: { key: string; reason: string }[] = [];
  const failures = await eachJob(pending, async (job) => {
    const eventId = job.stage_event_id!;
    // Only this event counts as synced; a newer one that landed meanwhile goes next pass.
    const settle = () => api("jobs.patch", { id: job.id, expect: { stage_event_id: eventId }, set: { synced_event_id: eventId } });
    try {
      const written = await sourceFor(job.source).writeBack(job, { stage: job.stage, eventId });
      await settle();
      if (written) synced.push(`${job.key}:${job.stage}`);
    } catch (error) {
      if (!(error instanceof SourceGoneError)) throw error;
      // Marking the event synced is the give-up record: no column needed, and a later stage event is tried afresh.
      await settle();
      gaveUp.push({ key: job.key, reason: error.message });
    }
  });
  return { synced, gaveUp, errors: failures };
}

/**
 * Runs a source step for each job on its own, so one issue the source refuses (a malformed state, an
 * outage) does not hold back the rest. Returns the failures instead of throwing, so a caller that
 * must not fail on them can report them; the jobs that went through are not redone.
 */
async function eachJob(list: readonly Job[], step: (job: Job) => Promise<void>) {
  const failed: string[] = [];
  for (const job of list) {
    await step(job).catch((error: unknown) => void failed.push(`${job.key}: ${error instanceof Error ? error.message : String(error)}`));
  }
  return failed;
}

/** This machine's factory checkouts, keyed by the GitHub repo each one tracks. */
export async function factoryCheckouts() {
  const checkouts = new Map<string, string>();
  for (const path of config.factory.repos) checkouts.set(await checkoutRepo(path), path);
  return checkouts;
}

const factoryRepos = async () => [...(await factoryCheckouts()).keys()];

/** Adds this machine's checkouts to the repository registry; the first becomes the default when none is. */
export async function registerCheckouts() {
  const repos = await factoryRepos();
  await api("repos.register", { repos, by: `runner ${(await thisMachine()).name}` });
  return repos;
}

/**
 * Claims ready jobs this machine has room for: its own working jobs plus the queued jobs no
 * machine holds yet in the repos it can launch stay under its limit, so each machine queues only
 * what it could launch and the rest waits for one with room. The panel does the claim itself
 * (lib/runner-api/claim.ts). Each job goes to the repo its Repository label names, else to
 * the default repo (see lib/repositories.ts); with an empty registry, to this machine's first checkout.
 * A retry routes again from the labels the issue has now. A job pinned to a machine is claimed by that machine alone.
 */
export async function claim({
  sources = allSources(),
  repos = factoryRepos,
  registry = () => api("repos.read"),
}: { sources?: readonly SourceAdapter<JobSource>[]; repos?: () => Promise<string[]>; registry?: () => Promise<Registry> } = {}) {
  const ready: { source: SourceAdapter<JobSource>; draft: JobDraft }[] = [];
  const failed: string[] = [];
  // One source down must not hold back the others; its error is thrown once they are claimed.
  for (const source of sources) {
    try {
      for (const draft of await source.ready()) {
        if (isJobKey(draft.key)) ready.push({ source, draft });
        else failed.push(`${source.source} offered ${draft.key}, which is not a job key (see lib/factory.ts)`);
      }
    } catch (error) {
      failed.push(`${source.source}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const claimed = ready.length === 0 ? { claimed: [], inFlight: 0 } : await claimDrafts(ready, repos, registry);
  if (failed.length > 0) throw new Error(`could not read ready work from ${failed.join("; ")} (claimed ${claimed.claimed.join(", ") || "nothing"})`);
  return claimed;
}

async function claimDrafts(ready: readonly { source: SourceAdapter<JobSource>; draft: JobDraft }[], repos: () => Promise<string[]>, registry: () => Promise<Registry>) {
  const [checkouts, known] = await Promise.all([repos(), registry()]);
  const targets = [...new Set([...checkouts, ...known.filter((r) => r.enabled).map((r) => r.repo)])];
  if (targets.length === 0) throw new Error("no repository is registered and factory.repos is empty, so there is no repository to claim work for");
  const targetOf = (source: SourceAdapter<JobSource>, draft: JobDraft) => routeRepo(source.overrides(draft.sourceState), known).repo ?? checkouts[0] ?? targets[0]!;
  return api("jobs.claim", {
    ready: ready.map(({ source, draft }) => ({ source: source.source, draft, target: targetOf(source, draft) })),
    targets,
    maxInFlight: config.factory.maxInFlight,
  });
}

/** Tells each queued job's source it was picked up; the adapter skips jobs it already announced. */
export async function announceClaims() {
  const queued = await api("jobs.find", { held: "mine", stages: ["queued"], order: "claimed" });
  const failed = await eachJob(parseJobs(queued), (job) => sourceFor(job.source).announceClaim(job));
  // Thrown so the intent is retried and the timer reports it.
  if (failed.length > 0) throw new Error(`could not announce ${failed.join("; ")}`);
}

export function launchMessage(job: Job) {
  const ownerNote = ownerNoteSection(job);
  return [
    `Work ${sourceFor(job.source).describe(job)}: ${job.title}`,
    job.url,
    "",
    "This is an unattended projecthub-factory run. Follow the factory playbook named under Factory playbook at the end of this message. Report every stage with the report_stage tool, never ask in this thread, never merge yourself: end with a merge assessment and the factory decides. Before you report pr, run factory-verify on the commit you pushed (the report_stage reply for verifying names the command); the factory merges only a head whose checks passed there.",
    "",
    "## Issue",
    "",
    job.description?.trim() || "(The issue has no description.)",
    ...(job.kind ? ["", kindSection(job.kind)] : []),
    ...(job.agent_team ? ["", agentTeamSection(job.agent_team)] : []),
    ...(job.previous_failure
      ? [
          "",
          `This is attempt ${job.attempt}. The previous attempt failed: ${job.previous_failure} Start fresh on this branch, which was cut from the base branch.`,
        ]
      : []),
    ...(ownerNote ? ["", ownerNote] : []),
    ...(job.resume_context
      ? [
          "",
          "An earlier run on this branch stopped with a question, and the reporter answered it. Treat the answer as the spec.",
          "",
          job.resume_context,
        ]
      : []),
  ].join("\n");
}

/**
 * The text a thread gets, with the source's private images saved on this machine and listed. A
 * failure here keeps the original text: the agent can still work, and a launch is never blocked.
 */
export async function withLocalImages(job: Pick<Job, "source" | "key" | "source_state">, text: string) {
  try {
    return (await sourceFor(job.source).localizeImages?.(job, text)) ?? text;
  } catch (error) {
    console.log(JSON.stringify({ at: new Date().toISOString(), event: "images:error", key: job.key, error: error instanceof Error ? error.message : String(error) }));
    return text;
  }
}

export async function toLaunch(machineId: string) {
  return parseJobs(await api("jobs.toLaunch", null, machineId)).map((job) => ({
    job,
    key: job.key,
    sandbox_id: null,
    attempt: job.attempt,
    source: job.source,
    source_state: job.source_state,
    repo: job.repo,
    branch: attemptBranch(job.key, job.attempt),
    threadTitle: `${job.key} ${job.title}`,
    message: launchMessage(job),
    kind: job.kind ?? null,
    team: Boolean(job.agent_team),
  }));
}

export async function cleanup(dryRun = false) {
  const { jobs, elsewhere } = await api("jobs.states");
  const byKey = new Map(jobs.map((j) => [j.key, j]));
  const others = new Set(elsewhere);
  // One after the other: both edit the same repo's worktree list and refs, and git locks them.
  // Each on its own, so a repo GitHub or T3 cannot answer for still gets its subagent worktrees cleaned.
  const reports = [];
  const errors: { repo: string; step: string; error: string }[] = [];
  const steps = [
    ["factory", (repo: string) => cleanupRepo(repo, byKey, config.factory.cleanupGraceDays, { dryRun, elsewhere: others })],
    ["subagents", (repo: string) => cleanupSubagentWorktrees(repo, config.factory.subagentIdleHours, { dryRun })],
  ] as const;
  for (const repo of config.factory.repos) {
    for (const [step, clean] of steps) {
      try {
        reports.push(await clean(repo));
      } catch (error) {
        errors.push({ repo, step, error: error instanceof Error ? error.message : String(error) });
      }
    }
  }
  return {
    removed: reports.flatMap((r) => r.removed),
    held: reports.flatMap((r) => r.held),
    archive: reports.flatMap((r) => r.archive),
    errors,
  };
}

/**
 * The one way the runner binds a thread to a job. It delivers an owed stop right after, so a
 * stop recorded while the launch was pending reaches the thread however the binding happened.
 */
export async function bindThread(key: string, threadId: string) {
  const bound = await api("jobs.patch", { key, set: { t3_thread_id: threadId, updated_at: new Date() } });
  if (!bound) throw new Error(`No claimed job ${key}`);
  const stopped = await deliverStops(bound.id);
  return { bound: key, threadId, stopped: stopped.length > 0 };
}

/** True when GitHub has finished computing mergeability for every open factory PR. */
export async function pullRequestsSettled() {
  const open = await api("jobs.find", { held: "mine", stages: ["pr"], set: ["pr_url"] });
  for (const job of open) {
    if ((await github.pullRequest(job.pr_url!)).mergeable === "unknown") return false;
  }
  return true;
}

/**
 * The source took the job away: the factory label came off, or the issue was canceled or
 * deleted. A run still in flight or waiting is told to stop and marked failed; the source already
 * says what the human wants, so nothing is written back. The stop is recorded on the job and
 * driven to a confirmed end by runner/stops.ts; the job keeps its capacity until then.
 */
export async function stopJob(id: JobId, detail: string) {
  const { source, externalId } = parseJobId(id);
  // A stop intent can come from an unrelated label change; act only if the source really took the job away.
  const check = await sourceFor(source).confirmStop(externalId, detail);
  if (!check.stop) return "still labeled";
  const reopen = check.reopen;

  // A stage report can land between the read and the claim; read again and retry the claim.
  for (let tries = 0; tries < 3; tries++) {
    const [row] = await api("jobs.find", { ids: [id] });
    if (!row) return "not claimed";
    const job = parseJob(row);
    // Stopped already, perhaps by a retry whose side effects failed: finish them, they are idempotent.
    // A stopped job that merged since is done; only a stop still owed to its thread is left to send.
    if (isStopped(job)) {
      if (job.stage === "failed") return finishStop(job);
      await deliverStops(job.id);
      return "stopped";
    }
    if (!canTransition(job.stage, "failed", "stop")) return "not running";

    const eventId = runnerEventId("stop", job.external_id, job.attempt, job.stage_event_id ?? job.stage);
    const now = new Date();
    const stopped = await api("jobs.patch", {
      id,
      expect: { stage: job.stage, stage_event_id: job.stage_event_id },
      set: {
        stage: "failed",
        stage_at: now,
        stage_summary: `Stopped: ${detail}.`,
        question: null,
        stage_event_id: eventId,
        synced_event_id: eventId,
        stop_event_id: eventId,
        stop: requestedStop({ at: now, by: SOURCE_SHAPES[job.source].label, reason: detail, reopen }),
        updated_at: now,
      },
    });
    if (!stopped) continue;
    return finishStop(parseJob(stopped));
  }
  throw new Error("the stage kept changing; the stop is retried");
}

/**
 * The stop is recorded on the job, so it survives whatever happens to the thread binding. The
 * message goes to whichever thread the job is bound to, once per thread: now if it is known,
 * or when a launch, its recovery or the thread's own session start records it. A first look at
 * the thread follows at once, so a job that never had one settles now; the source is reopened
 * when the stop settles (runner/stops.ts).
 */
export async function finishStop(job: Job) {
  await deliverStops(job.id);
  await postEvent({
    eventId: job.stage_event_id,
    sessionId: job.session_id ?? runnerEventId("stop", job.external_id),
    at: job.stage_at!.getTime(),
    kind: "stage",
    stage: "failed",
    summary: job.stage_summary,
    jobKey: job.key,
  });
  await confirmStops({ only: [job.id] });
  return "stopped";
}

export type LaunchSlot = { id: string; repos: readonly string[]; maxInFlight: number };

/** The harness new threads start on: the panel's saved settings, else this runner's config. */
export async function effectiveHarness() {
  return resolveHarness(await api("settings.read"), config.factory);
}

/** One read of the settings for a launch pass: the harness, and where threads start. */
export async function launchSettings() {
  const saved = await api("settings.read");
  return { harness: resolveHarness(saved, config.factory), execution: resolveExecution(saved) };
}

/** What the people with these jobs set for their own, looked up by a job's person. */
export async function prefsOf(people: readonly (string | null)[]) {
  const found = new Map(await api("prefs.of", [...new Set(people.filter((p) => p !== null))]));
  return (person: string | null) => (person ? found.get(person) : undefined) ?? NO_PREFS;
}

/**
 * Marks a queued job as being launched by this machine, as one compare-and-set: false when another
 * launch or machine holds the job, it is pinned to another machine, the machine has no checkout of its repo, or the machine is full.
 * The harness, where it runs and the ticket's overrides
 * are recorded with the marker, so a launch that launch recovery binds later still says what it ran on.
 */
export const claimLaunch = (
  key: string,
  marker: string,
  { id, repos, maxInFlight }: LaunchSlot,
  harness?: HarnessChoice,
  where?: { execution: Execution; ticket: TicketRecord | null; base?: string; playbooks?: string; quiet?: QuietMinutes | null },
) => api("jobs.claimLaunch", { key, marker, repos, maxInFlight, harness: harness && { provider: harness.provider, model: harness.model }, where }, id);

/** Clears a launch that made no thread, with any sandbox and login slot it held; the caller ends the sandbox first. */
export async function releaseLaunch(key: string, marker: string) {
  await api("jobs.patch", {
    key,
    expect: { t3_thread_id: marker },
    set: { t3_thread_id: null, machine_id: null, provider: null, model: null, execution: null, ticket_overrides: null, base_branch: null, quiet_minutes: null, sandbox_id: null, codex_slot: null },
  });
}

/** Leases a free login slot to a launch that holds its marker; undefined when every slot is held. */
export const leaseCodexSlot = (key: string, marker: string, slots: readonly string[]) => leaseSlot({ key, expect: { t3_thread_id: marker } }, slots);

/** Records the harness a launch fell back to after its sandbox refused the one it was claimed with. */
export async function recordHarness(key: string, marker: string, { provider, model }: HarnessChoice) {
  await api("jobs.patch", { key, expect: { t3_thread_id: marker }, set: { provider, model } });
}

export async function recordSandbox(key: string, marker: string, sandboxId: string) {
  const recorded = await api("jobs.patch", { key, expect: { t3_thread_id: marker }, set: { sandbox_id: sandboxId } });
  if (!recorded) throw new Error(`${key} no longer holds launch ${marker}`);
}

export const machineInFlight = (machineId: string) => api("jobs.inFlight", null, machineId);

/** How many jobs this machine runs at once: what the Machines page says, else its config. */
export const maxJobs = async (machineId: string) => (await api("machine.maxJobs", null, machineId)) ?? config.factory.maxInFlight;

export async function pendingLaunches() {
  const rows = await api("jobs.find", { held: "mine", is: ["pendingLaunch"] });
  return rows.map((i) => ({
    key: i.key,
    repo: i.repo,
    marker: i.t3_thread_id!,
    branch: attemptBranch(i.key, i.attempt),
    stage: i.stage,
    execution: i.execution,
    sandbox_id: i.sandbox_id,
    codex_slot: i.codex_slot,
  }));
}


/**
 * Sends the stop message to every stopped job's thread that has not had it; claimed per thread.
 * T3 queues it behind a busy thread's turn, so it only asks: runner/stops.ts confirms the work
 * ended and interrupts what does not.
 */
export async function deliverStops(id?: JobId) {
  const due = await api("jobs.find", { held: "mine", is: ["stopDeliverable"], ids: id && [id] });
  const delivered: string[] = [];
  for (const job of due) {
    const threadId = job.t3_thread_id!;
    const claimed = await api("jobs.patch", { id: job.id, expect: { t3_thread_id: threadId }, differs: { stop_sent_to: threadId }, set: { stop_sent_to: threadId } });
    if (!claimed) continue;
    // A hibernated thread settled before its sandbox was snapshotted, and teardown discards it: nothing to stop.
    if (isHibernated(job)) {
      await stopDelivered(job.id, threadId);
      delivered.push(job.key);
      continue;
    }
    const host = hosts.forJob(job);
    try {
      if ((await threads.state(threadId, host)) !== "gone") {
        // A box's run takes no message while it works, so the stop ends the run itself.
        if (isBoxRef(threadId)) await threads.interrupt(threadId, `projecthub-factory:stop:${job.id}`, "The factory stopped this run.", host);
        else
          await threads.send(
            threadId,
            `Stop working on ${job.key}. ${job.stage === "failed" ? job.stage_summary : "The factory stopped this run."} Do not push, do not open or update a PR. End the turn now.`,
            host,
          );
      }
    } catch (error) {
      await api("jobs.patch", { id: job.id, expect: { stop_sent_to: threadId }, set: { stop_sent_to: job.stop_sent_to } });
      throw error;
    }
    await stopDelivered(job.id, threadId);
    delivered.push(job.key);
  }
  return delivered;
}

/**
 * A missed stop webhook must not leave a run going. Each tick reads every claimed, unfinished
 * job from its source, one query per source, and records a stop through stopJob, the webhook's own
 * path, for any that lost the label, was closed, or is gone. A failed fetch decides nothing for
 * that source's jobs; the other sources still go.
 */
export async function reconcileStops({
  sources = allSources(),
  stop = stopJob,
  only,
}: {
  sources?: readonly SourceAdapter<JobSource>[];
  stop?: (id: JobId, detail: string) => Promise<string>;
  /** Restricts the check to these jobs; the regression script uses it to stay off live ones. */
  only?: JobId[];
} = {}) {
  const stopped: { key: string; reason: string; result: string }[] = [];
  const unknown: string[] = [];
  for (const source of sources) {
    // A job no machine holds yet has no thread, so any machine that may run it may record its stop.
    const open = parseJobs(await api("jobs.find", { held: "mine or free", source: source.source, stages: STOPPABLE, ids: only }));
    if (open.length === 0) continue;
    let wanted: Awaited<ReturnType<typeof source.stopWanted>>;
    try {
      wanted = await source.stopWanted(open);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      unknown.push(sources.length > 1 ? `${source.source}: ${message}` : message);
      continue;
    }
    for (const { job, reason } of wanted) {
      stopped.push({ key: job.key, reason, result: await stop(job.id, reason) });
    }
  }
  return unknown.length === 0 ? stopped : { unknown: unknown.join("; "), ...(stopped.length > 0 && { stopped }) };
}
