import "./test-guard";
import assert from "node:assert/strict";
import { cardStatus } from "../components/panel/card-status";
import { boardCards, type BoardCard } from "../components/panel/cards";
import { formatAge } from "../components/panel/format";
import { STAGES, type Stage } from "../lib/events";
import { decideMerge, DEFAULT_POLICY, type Autonomy, type DecisionInput, type MergeDecision, type MergeWatch, type PrFacts } from "../lib/merge-decision";
import { NO_SECRETS } from "../lib/secret-scan";
import type { StopView } from "../lib/stop";
import { linearJob, usageRun } from "./fixtures";

type Card = Parameters<typeof cardStatus>[0];

const card = (over: Partial<Card> & { stage?: Stage } = {}): Card => ({
  stage: "implementing",
  stop: null,
  question: null,
  mergeDecision: null,
  nudgedAt: null,
  latest: null,
  sourceLink: { label: "FAC-1", href: "/tasks/FAC-1" },
  ...over,
});
const label = (over: Partial<Card>) => cardStatus(card(over))?.label ?? null;

const active = { status: "active" } as BoardCard["latest"];
const stop = (view: StopView) => ({ view, thread: null });
const unconfirmed = stop({ kind: "unconfirmed", reason: "still running" });
const stopping = stop({ kind: "stopping", step: "asked the agent" });
const confirmed = stop({ kind: "confirmed", evidence: "The sandbox is gone." });
const nudgedAt = new Date();

// --- decisions, through the real decideMerge so the reason strings round-trip
const NOW = 1_800_000_000_000;
const facts = (over: Partial<PrFacts> = {}): PrFacts => ({
  headSha: "h1",
  mergeable: "mergeable",
  checks: "success",
  bugbot: { review: { state: "reviewed" }, findings: [] },
  files: [],
  secrets: NO_SECRETS,
  ...over,
});
function decide(autonomy: Autonomy, over: Partial<DecisionInput> = {}): MergeDecision {
  const { outcome, reasons } = decideMerge({
    policy: { ...DEFAULT_POLICY, autonomy },
    assessment: { recommendation: "merge", interpretation: "i", assumptions: [], confidence: { confident: true } },
    labels: [],
    pr: facts(),
    headSeenAt: NOW - 60_000,
    now: NOW,
    evidence: { state: "verified", sha: "h1", passed: 4, total: 4, producer: "agent" },
    runner: { kind: "unavailable", reason: "no sandbox" },
    browser: false,
    trustEdits: [],
    ...over,
  });
  return { outcome, reasons, autonomy, evaluatedAt: new Date(NOW).toISOString(), headSha: "h1", headSeenAt: null, stageEventId: null };
}
const inPr = (mergeDecision: MergeDecision | null) => label({ stage: "pr", mergeDecision });
const bugbotPending = { review: { state: "pending" }, findings: [] } as const;

const failedCi = decide("trial", { pr: facts({ checks: "failure" }) });
const runningCi = decide("auto", { pr: facts({ checks: "pending" }) });
assert.equal(inPr(failedCi), "CI failed");
assert.equal(inPr(runningCi), "CI running");
assert.equal(inPr(decide("auto", { pr: facts({ checks: "pending", bugbot: bugbotPending }) })), "CI running", "CI is named ahead of Bugbot");
assert.equal(inPr(decide("auto", { pr: facts({ bugbot: bugbotPending }) })), "Checking", "waiting on Bugbot alone is not CI running");
assert.equal(inPr(decide("auto", { pr: facts({ checks: "pending" }), headSeenAt: NOW - 61 * 60_000 })), "Review", "checks that timed out are the owner's");
assert.equal(inPr(decide("trial", { evidence: { state: "failed", sha: "h1", failed: ["test"], passed: 3, total: 4 } })), "Review", "failed factory evidence with passing CI is not CI failed");
assert.equal(inPr(null), "Review", "no decision yet");
assert.equal(inPr(decide("off", { pr: null })), "Review", "autonomy off");
assert.equal(inPr(decide("trial")), "Ready to merge");
assert.equal(inPr(decide("auto")), "Merging");
assert.equal(inPr({ ...decide("off", { pr: null }), merging: { headSha: "h1", method: "squash", at: new Date(NOW).toISOString() } }), "Merging", "an approved merge in flight");
assert.equal(cardStatus(card({ stage: "pr", mergeDecision: failedCi }))?.title, failedCi.reasons.join(" "), "the reasons are on hover");
assert.equal(label({ stage: "pr", sourceLink: null }), null, "an untracked run in pr waits on no decision");

const merged = (state: MergeWatch["state"]) => ({
  ...decide("auto"),
  merged: { sha: "abc", method: "squash" as const, at: new Date(NOW).toISOString(), base: "main", title: "t", commits: 1 },
  watch: { state, until: new Date(NOW).toISOString(), failed: [], revertPr: null, reason: state === "revert_failed" ? "a conflict" : null },
});
for (const [state, expected] of [["watching", "Watching"], ["reverted", "Reverted"], ["revert_failed", "Revert failed"], ["green", null], ["expired", null]] as const) {
  assert.equal(label({ stage: "merged", mergeDecision: merged(state), latest: active }), expected, `merged, watch ${state}`);
}

// --- every badge alone, and the plain cards
assert.equal(label({ stop: unconfirmed }), "Check stop");
assert.equal(label({ stage: "waiting", question: "Which one?" }), "Question");
assert.equal(label({ stop: stopping }), "Stopping");
assert.equal(label({ nudgedAt }), "Stuck");
assert.equal(label({ stage: "failed", stop: confirmed }), "Stopped");
assert.equal(label({ latest: active }), "Working");
assert.equal(label({}), null);
for (const stage of ["queued", "merged", "failed"] as const) assert.equal(label({ stage }), null, `a plain ${stage} card has no badge`);
assert.equal(label({ stage: "merged", latest: active }), null);
assert.equal(label({ stage: "failed", latest: active }), null);
const running: Record<Stage, string | null> = {
  queued: "Working",
  triage: "Working",
  investigating: "Working",
  implementing: "Working",
  verifying: "Working",
  pr: "Review",
  waiting: "Question",
  merged: null,
  failed: null,
};
for (const stage of STAGES) assert.equal(label({ stage, latest: active }), running[stage], `${stage} with a live run`);

// --- collisions: what waits on a person first
assert.equal(label({ stage: "waiting", stop: unconfirmed, nudgedAt, latest: active }), "Check stop", "an unconfirmed stop beats everything");
assert.equal(label({ stage: "pr", stop: unconfirmed, mergeDecision: failedCi }), "Check stop");
assert.equal(label({ stage: "merged", stop: unconfirmed, mergeDecision: merged("revert_failed") }), "Check stop");
assert.equal(label({ stage: "waiting", stop: stopping, nudgedAt, latest: active }), "Question");
assert.equal(label({ stage: "pr", mergeDecision: null, nudgedAt, latest: active }), "Review");
assert.equal(label({ stage: "pr", mergeDecision: runningCi, nudgedAt, latest: active }), "Stuck");
assert.equal(label({ stage: "pr", mergeDecision: runningCi, latest: active }), "CI running");

// --- time in stage
for (const [ms, text] of [[-5_000, "<1m"], [0, "<1m"], [59_999, "<1m"], [60_000, "1m"], [3_599_999, "59m"], [3_600_000, "1h"], [86_399_999, "23h"], [86_400_000, "1d"], [200_000_000, "2d"]] as const) {
  assert.equal(formatAge(ms), text, `${ms}ms`);
}

// --- what boardCards gives the card
const claimedAt = new Date(NOW - 3_600_000);
const stageAt = new Date(NOW - 60_000);
const job = { ...linearJob("card-status", "FAC-9"), attempt: 1, stage: "queued" as const, stage_at: null, claimed_at: claimedAt, updated_at: new Date(NOW), pr_url: null, model: "claude-sonnet-5", merge_decision: null, stop: null, evidence: null };
const one = (over: Record<string, unknown> = {}, rows: readonly unknown[] = []) => boardCards([{ ...job, ...over } as never], rows as never)[0]!;
assert.deepEqual(one().stageAt, claimedAt, "a queued job counts from its claim, not its latest write");
assert.deepEqual(one({ stage: "implementing", stage_at: stageAt }).stageAt, stageAt, "a stage move restarts the count");
assert.deepEqual(one({ stage: "implementing" }).stageAt, job.updated_at);
assert.equal(one().prNumber, null);
assert.equal(one({ pr_url: "https://github.com/o/r/pull/123" }).prNumber, 123);
assert.equal(one().model, "claude-sonnet-5", "the launch model before a run reports one");
assert.equal(one({}, [usageRun("FAC-9", "claude-opus-5-5")]).model, "claude-opus-5-5", "else the run's");

console.log("card status: ok");
