import assert from "node:assert/strict";
import type { MergeDecision } from "../lib/merge-decision";
import type { OutcomeRow } from "../lib/outcomes";

const { groupSummaries, outcomeOf, summarize, weekOf } = await import("../lib/outcomes");

const AT = "2026-12-01T00:00:00.000Z";
const decision = (over: Partial<MergeDecision>): MergeDecision => ({
  outcome: "merge",
  reasons: [],
  autonomy: "auto",
  evaluatedAt: AT,
  headSha: "h",
  headSeenAt: null,
  stageEventId: null,
  ...over,
});
const merged = (via?: "auto" | "inbox" | "run_detail") => ({ sha: "m", method: "squash" as const, at: AT, base: "main", title: "t", commits: 1, ...(via && { via }) });
const watch = (state: "watching" | "green" | "expired" | "reverted" | "revert_failed") => ({ state, until: AT, failed: [], revertPr: null, reason: null });
const assessment = (recommendation: "merge" | "handover") => ({
  recommendation,
  interpretation: "i",
  assumptions: [],
  confidence: recommendation === "merge" ? { confident: true } : { confident: false, reason: "unsure" },
});
const job = (over: Partial<OutcomeRow>): OutcomeRow =>
  ({ stage: "merged", attempt: 1, kind: "bug", model: "m", claimed_at: new Date(AT), merge_decision: null, merge_assessment: null, cost: 1, ...over }) as OutcomeRow;

// --- how a job ended
assert.equal(outcomeOf({ stage: "merged", merge_decision: decision({ merged: merged("auto") }) }), "merged_auto");
assert.equal(outcomeOf({ stage: "merged", merge_decision: decision({ merged: merged("inbox") }) }), "merged_owner");
assert.equal(outcomeOf({ stage: "merged", merge_decision: decision({ merged: merged("run_detail") }) }), "merged_owner");
assert.equal(outcomeOf({ stage: "merged", merge_decision: decision({ merged: merged() }) }), "merged_owner", "a merge recorded before its entry point was kept is not the factory's");
assert.equal(outcomeOf({ stage: "merged", merge_decision: null }), "merged_owner", "a PR merged on GitHub has no factory merge");
assert.equal(outcomeOf({ stage: "merged", merge_decision: decision({ merged: merged("auto"), watch: watch("green") }) }), "merged_auto");
assert.equal(outcomeOf({ stage: "merged", merge_decision: decision({ merged: merged("auto"), watch: watch("reverted") }) }), "reverted");
assert.equal(outcomeOf({ stage: "merged", merge_decision: decision({ merged: merged("auto"), watch: watch("revert_failed") }) }), "reverted", "a revert that failed is still a merge that went bad");
assert.equal(outcomeOf({ stage: "failed", merge_decision: null }), "failed");
assert.equal(outcomeOf({ stage: "waiting", merge_decision: null }), "waiting");
assert.equal(outcomeOf({ stage: "pr", merge_decision: decision({ outcome: "handover" }) }), "awaiting_owner");
assert.equal(outcomeOf({ stage: "pr", merge_decision: decision({ outcome: "pending" }) }), "in_review");
assert.equal(outcomeOf({ stage: "pr", merge_decision: null }), "in_review");
for (const stage of ["queued", "triage", "investigating", "implementing", "verifying"] as const) assert.equal(outcomeOf({ stage, merge_decision: null }), "in_progress");
assert.equal(outcomeOf({ stage: "merged", merge_decision: { not: "a decision" } as unknown as MergeDecision }), "merged_owner", "a stored decision that does not parse is ignored");

// --- the rates
const rows: OutcomeRow[] = [
  job({ merge_decision: decision({ merged: merged("auto") }), merge_assessment: assessment("merge"), cost: 2 }),
  job({ merge_decision: decision({ merged: merged("auto") }), merge_assessment: assessment("merge"), cost: 2, attempt: 2 }),
  job({ merge_decision: decision({ merged: merged("inbox") }), merge_assessment: assessment("handover"), cost: 1 }),
  job({ merge_decision: decision({ merged: merged("auto"), watch: watch("reverted") }), merge_assessment: assessment("merge"), cost: 1 }),
  job({ stage: "failed", merge_assessment: assessment("merge"), cost: 4 }),
  job({ stage: "failed", cost: 0 }),
  job({ stage: "waiting", cost: 0 }),
  job({ stage: "pr", merge_decision: decision({ outcome: "handover" }), cost: 0 }),
];
const all = summarize(rows);
assert.equal(all.jobs, 8);
assert.deepEqual(
  { ...all.counts },
  { merged_auto: 2, merged_owner: 1, reverted: 1, failed: 2, waiting: 1, awaiting_owner: 1, in_review: 0, in_progress: 0 },
);
assert.equal(all.mergeRate, 3 / 6, "merged and stayed, over the six finished jobs");
assert.equal(all.autoShare, 2 / 3);
assert.equal(all.revertRate, 1 / 4, "one of the four that merged");
assert.equal(all.failRate, 2 / 6);
assert.equal(all.retryRate, 1 / 8);
assert.deepEqual(all.recommendedMergeBad, { of: 4, bad: 2 }, "the revert and the failure that said merge");
assert.deepEqual(all.recommendedHandoverMerged, { of: 1, merged: 1 });
assert.equal(all.costPerMerged, 10 / 3, "all spend, failed jobs included, over the merges that stayed");
assert.equal(all.unpriced, 0);

const none = summarize([]);
assert.equal(none.mergeRate, null);
assert.equal(none.costPerMerged, null);
assert.equal(summarize([job({ stage: "failed" })]).revertRate, null, "no merge, no revert rate");

const unpriced = summarize([job({ cost: 1 }), job({ cost: null })]);
assert.equal(unpriced.unpriced, 1);
assert.equal(unpriced.costPerMerged, null, "an unpriced job hides the cost rather than understate it");

// --- weeks and groups
assert.equal(weekOf(new Date("2026-12-27T23:00:00Z")), "2026-12-21", "a Sunday belongs to the week that began on Monday the 21st");
assert.equal(weekOf(new Date("2026-12-28T00:00:00Z")), "2026-12-28");
assert.equal(weekOf(new Date("2026-12-23T12:00:00Z")), "2026-12-21");
const groups = groupSummaries([job({ kind: "feature" }), job({ kind: "bug" }), job({ kind: "bug", stage: "failed" })], (row) => row.kind ?? "none");
assert.deepEqual(groups.map(([name, s]) => [name, s.jobs]), [["bug", 2], ["feature", 1]]);

console.log("outcomes regressions passed");
