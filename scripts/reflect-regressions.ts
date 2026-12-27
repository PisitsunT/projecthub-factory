import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { AssessmentInput } from "../lib/assessment";
import type { MergeDecision } from "../lib/merge-decision";
import type { ReflectItem, ReflectJob } from "../lib/reflect";

const { isProtectedPath, MIN_JOBS_PER_PROPOSAL, packet, packetItem, PROTECTED_PATHS, problemsOf } = await import("../lib/reflect");

const root = resolve(import.meta.dirname, "..");
const AT = new Date("2026-12-21T00:00:00.000Z");
const decision = (over: Partial<MergeDecision>): MergeDecision => ({
  outcome: "merge",
  reasons: [],
  autonomy: "auto",
  evaluatedAt: AT.toISOString(),
  headSha: "h",
  headSeenAt: null,
  stageEventId: null,
  ...over,
});
const merged = (via: "auto" | "inbox") => ({ sha: "m", method: "squash" as const, at: AT.toISOString(), base: "main", title: "t", commits: 1, via });
const watch = (state: "green" | "reverted") => ({ state, until: AT.toISOString(), failed: state === "reverted" ? ["ci"] : [], revertPr: null, reason: null });
const assessment = (recommendation: "merge" | "handover"): AssessmentInput => ({
  recommendation,
  interpretation: "built the search filter",
  assumptions: ["names are case-insensitive"],
  confidence: recommendation === "merge" ? { confident: true } : { confident: false, reason: "unsure about sorting" },
});
const job = (over: Partial<ReflectJob>): ReflectJob => ({
  key: "FAC-1",
  title: "Search is case-sensitive",
  url: "https://linear.app/x/FAC-1",
  kind: "bug",
  model: "claude-opus-5-6",
  stage: "merged",
  stage_summary: null,
  question: null,
  answer: null,
  pr_url: null,
  attempt: 1,
  previous_failure: null,
  claimed_at: AT,
  merge_decision: null,
  merge_assessment: null,
  ...over,
});

// --- which jobs went wrong
assert.deepEqual(problemsOf(job({ merge_decision: decision({ merged: merged("auto") }), merge_assessment: assessment("merge") })), [], "a clean merge is not a problem");
assert.deepEqual(problemsOf(job({ stage: "failed" })), ["failed"]);
assert.deepEqual(problemsOf(job({ stage: "waiting" })), ["waiting"]);
assert.deepEqual(problemsOf(job({ attempt: 2, merge_decision: decision({ merged: merged("auto") }) })), ["retried"]);
assert.deepEqual(
  problemsOf(job({ merge_decision: decision({ merged: merged("auto"), watch: watch("reverted") }), merge_assessment: assessment("merge") })),
  ["reverted", "merge_recommended_but_bad"],
);
assert.deepEqual(problemsOf(job({ stage: "failed", merge_assessment: assessment("merge") })), ["failed", "merge_recommended_but_bad"]);
assert.deepEqual(problemsOf(job({ merge_decision: decision({ merged: merged("inbox") }), merge_assessment: assessment("handover") })), [], "an owner merging a handover is the flow working");
assert.deepEqual(problemsOf(job({ stage: "pr", merge_decision: decision({ outcome: "handover" }), merge_assessment: assessment("handover") })), [], "a handover waiting for review is not wrong yet");

// --- the files a proposal never edits
for (const path of PROTECTED_PATHS) assert.ok(existsSync(join(root, path)), `${path} is protected but no longer exists; rename it here and in playbooks/reflect.md`);
const playbook = readFileSync(join(root, "playbooks/reflect.md"), "utf8");
for (const path of PROTECTED_PATHS) assert.ok(playbook.includes(`\`${path}\``), `playbooks/reflect.md does not name ${path}`);
assert.ok(isProtectedPath("hooks/verify.ts"));
assert.ok(isProtectedPath("./hooks/verify.ts"));
assert.ok(isProtectedPath("hooks\\verify.ts"), "a Windows path counts");
assert.ok(!isProtectedPath("playbooks/factory.md"));
assert.ok(!isProtectedPath("hooks/verify.ts.bak"), "only the file itself");
assert.ok(playbook.toLowerCase().includes("at least two jobs") && MIN_JOBS_PER_PROPOSAL === 2, "the playbook and the packet agree on the minimum");

// --- the packet
const quiet = packet({ days: 7, claimedJobs: 5, items: [], generatedAt: AT });
assert.ok(quiet.includes("5 jobs ran; 0 went wrong"));
assert.ok(quiet.includes("Nothing went wrong in this period."));
assert.ok(!quiet.includes("## Jobs"));

const long = "x".repeat(5000);
const bad: ReflectItem = {
  job: job({
    key: "FAC-2",
    stage: "merged",
    pr_url: "https://github.com/o/r/pull/9",
    attempt: 2,
    previous_failure: long,
    merge_decision: decision({ merged: merged("auto"), watch: watch("reverted"), reasons: ["A check failed on the latest commit."] }),
    merge_assessment: assessment("merge"),
  }),
  stages: [
    { at: new Date("2026-12-21T01:00:00Z"), payload: { stage: "investigating", summary: "Looking at the search code." } },
    { at: new Date("2026-12-21T02:00:00Z"), payload: { nonsense: true } },
    { at: new Date("2026-12-21T03:00:00Z"), payload: { stage: "pr", summary: "Opened the PR." } },
  ],
  evidence: [
    {
      sha: "a".repeat(40),
      attempt: 2,
      producer: "runner",
      clean: true,
      checks: [
        { name: "lint", command: "bun lint", exitCode: 0, startedAt: AT.toISOString(), durationMs: 1, outputTail: "", passed: true },
        { name: "test", command: "bun test", exitCode: 1, startedAt: AT.toISOString(), durationMs: 1, outputTail: "FAIL search.test.ts\n```\nfence", passed: false },
      ],
    },
  ],
};
const text = packetItem(bad);
assert.ok(text.startsWith("### FAC-2: Search is case-sensitive"));
assert.ok(text.includes("Merged, then reverted"));
assert.ok(text.includes("Why it is here: Merged, then reverted; Needed another attempt; The agent recommended merge and it ended badly"));
assert.ok(text.includes("PR: https://github.com/o/r/pull/9"));
assert.ok(text.includes("[cut, 3800 more characters]"), "a long field is cut to 1200 characters");
assert.ok(!text.includes("x".repeat(1300)));
assert.ok(text.includes("Assumed: names are case-insensitive"));
assert.ok(text.includes("The factory's merge decision (merge): A check failed on the latest commit."));
assert.ok(text.includes("After the merge: reverted, failing ci"));
assert.ok(text.includes("investigating: Looking at the search code."));
assert.ok(text.includes("pr: Opened the PR."));
assert.ok(!text.includes("nonsense"), "a stage event that does not parse is left out");
assert.ok(text.includes("test `bun test` exit 1"));
assert.ok(!text.includes("lint `bun lint`"), "a passing check is not listed");
assert.ok(text.includes("commit aaaaaaa, attempt 2, run by runner"));
assert.ok(!text.includes("```\nfence"), "a fence inside check output cannot close the packet's own");

const full = packet({ days: 7, claimedJobs: 9, items: [bad, { job: job({ key: "FAC-3", stage: "failed" }), stages: [], evidence: [] }], generatedAt: AT });
assert.ok(full.includes("9 jobs ran; 2 went wrong"));
assert.ok(full.includes("- Failed: 1"));
assert.ok(full.includes("- Merged, then reverted: 1"));
assert.ok(full.indexOf("### FAC-2") < full.indexOf("### FAC-3"));

console.log("reflect regressions passed");
