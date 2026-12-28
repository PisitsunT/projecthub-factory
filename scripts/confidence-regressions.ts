import "./test-guard";
import assert from "node:assert/strict";
import { serve } from "./serve";

// The agent's ratings (lib/confidence.ts): what a report may say, where they show, and that they stay
// advice: the merge decision and the factory's own read of a commit's checks never see them.

const { eq } = await import("drizzle-orm");
const { db } = await import("../db/client");
const { auditLog, jobs, repoSettings } = await import("../db/schema");
const { assessmentInputSchema, parseAssessment } = await import("../lib/assessment");
const { CONFIDENCE_CHECK, confidenceCheck, dimensionsSummary, dimensionsTable, flagged } = await import("../lib/confidence");
const { TEST_MACHINE_ID } = await import("../lib/config");
const { github, pullsClient } = await import("../lib/github/pulls");
const { prCommentBody } = await import("../lib/merge-comments");
const { SOURCES } = await import("../lib/sources");
const { decideMerges } = await import("../runner/merge-decision");
const { linearJob } = await import("./fixtures");

const good = { rating: "good" as const };
const ratings = { risk: good, correctness: { rating: "check" as const, note: "The empty | case\nis a guess." }, security: { rating: "concern" as const, note: "It logs the token." }, performance: good, reversibility: good };
const report = { recommendation: "merge", interpretation: "Add a list", assumptions: [], confidence: { confident: true } };

// The report
assert.ok(parseAssessment(report), "a report without ratings still counts");
assert.deepEqual(parseAssessment({ ...report, dimensions: ratings })?.dimensions, ratings);
assert.equal(assessmentInputSchema.safeParse({ ...report, dimensions: { ...ratings, risk: { rating: "check" } } }).success, false, "anything but good says what to look at");
assert.equal(assessmentInputSchema.safeParse({ ...report, dimensions: { risk: good } }).success, false, "every dimension is rated");
assert.equal(assessmentInputSchema.safeParse({ ...report, dimensions: { ...ratings, risk: { rating: "fine" } } }).success, false);

// The texts
assert.deepEqual(flagged(ratings).map((d) => d.dimension), ["security", "correctness"], "concerns first");
assert.equal(dimensionsSummary(ratings), "Security: concern, Correctness: worth a look");
assert.equal(dimensionsSummary({ ...ratings, correctness: good, security: good }), "Good on every dimension");
assert.match(dimensionsTable(ratings), /\| Correctness \| Worth a look \| The empty \\\| case is a guess\. \|/, "a note can't break the table");
assert.equal(dimensionsTable(ratings).split("\n").length, 7);
assert.match(confidenceCheck(ratings, false).title, /^Not confident · Security: concern/);
const handover = { outcome: "handover" as const, reasons: ["r"], autonomy: "auto" as const, evaluatedAt: "", headSha: "h", headSeenAt: null, stageEventId: null };
assert.match(prCommentBody(handover, parseAssessment({ ...report, dimensions: ratings }))!, /- r\n\n\| \| \| \|/, "the owner who gets the PR sees them");
assert.ok(!prCommentBody(handover, parseAssessment(report))!.includes("|"));

// GitHub: the factory's own run is left out when it reads a commit
const posted: Record<string, unknown>[] = [];
const ours = { name: CONFIDENCE_CHECK.name, status: "completed", conclusion: "neutral", external_id: CONFIDENCE_CHECK.externalId };
const runsAt: Record<string, object[]> = { bare: [ours], named: [{ ...ours, external_id: "a-uuid", conclusion: "failure" }] };
const NOW = Date.now();
const stub = await serve(0, async (request) => {
  const path = new URL(request.url).pathname;
  if (path === "/repos/o/r/check-runs") return posted.push((await request.json()) as Record<string, unknown>), Response.json({}, { status: 201 });
  if (path === "/repos/o/denied/check-runs") return Response.json({ message: "Resource not accessible by integration" }, { status: 403 });
  const m = /^\/repos\/o\/r\/commits\/(\w+)\/(check-runs|status)$/.exec(path);
  if (m?.[2] === "check-runs") return Response.json({ total_count: runsAt[m[1]!]!.length, check_runs: runsAt[m[1]!] });
  if (m) return Response.json({ state: "pending", total_count: 0, statuses: [] });
  if (path.startsWith("/repos/o/r/git/commits/")) return Response.json({ committer: { date: new Date(NOW - 3_600_000).toISOString() } });
  return Response.json({ message: "Not Found" }, { status: 404 });
});
try {
  const client = pullsClient({ api: `http://localhost:${stub.port}`, tokens: { get: async () => "stub", evict: () => {} } });
  assert.equal((await client.checkState("o/r", "bare", { baseRef: "main", graceMs: 60_000, now: NOW })).checks, "none", "a repo without CI still has none");
  assert.equal((await client.commitChecks("o/r", "bare")).checks, "pending", "and it is no green check either");
  assert.deepEqual(await client.commitChecks("o/r", "named"), { checks: "failure", failed: [CONFIDENCE_CHECK.name] }, "a repo's own check of that name counts");
  assert.equal(await client.postConfidence("o/r", "h1", { title: "t", summary: "s" }), true);
  assert.deepEqual(posted, [{ name: "Merge confidence", external_id: CONFIDENCE_CHECK.externalId, head_sha: "h1", status: "completed", conclusion: "neutral", output: { title: "t", summary: "s" } }]);
  assert.equal(await client.postConfidence("o/denied", "h1", { title: "t", summary: "s" }), false, "an App without the permission changes nothing");
} finally {
  await stub.close();
}

// The runner's pass
const NS = `confidence-${NOW}`;
const REPO = `${NS}/web`;
const insert = (name: string, merge_assessment: object) => db.insert(jobs).values(linearJob(`${NS}-${name}`, `${NS}-${name}`, { machine_id: TEST_MACHINE_ID, repo: REPO, stage: "pr", pr_url: `https://github.com/${REPO}/pull/${name === "rated" ? 1 : 2}`, merge_assessment: merge_assessment as never }));
const read = async (name: string) => (await db.select().from(jobs).where(eq(jobs.key, `${NS}-${name}`)))[0]!;
let head = "h1";
const checks: string[] = [];
let fail = false;
github.pullDetail = async () => ({ state: "open", mergeable: "mergeable", headSha: head, baseRef: "main" });
github.pullChanges = async () => ({ files: [], secrets: { found: null, unread: null } });
github.checkState = async () => ({ checks: "success", bugbot: { state: "reviewed" } });
github.bugbotFindings = async () => [];
github.upsertComment = async () => "created";
github.postConfidence = async (_repo, sha, output) => {
  if (fail) throw new Error("GitHub is down");
  checks.push(`${sha} ${output.title}`);
  return true;
};
SOURCES.linear.labels = async () => ["factory"];
SOURCES.linear.note = async () => {};
const pass = (minutes: number) => decideMerges({ only: [`${NS}-rated`, `${NS}-plain`], now: NOW + minutes * 60_000 });
try {
  await db.insert(repoSettings).values({ repo: REPO, autonomy: "trial", updated_at: new Date(), updated_by: "owner@example.com" });
  await insert("rated", { ...report, dimensions: ratings });
  await insert("plain", report);
  fail = true;
  await pass(0);
  const [rated, plain] = [(await read("rated")).merge_decision!, (await read("plain")).merge_decision!];
  assert.deepEqual([rated.outcome, rated.reasons], [plain.outcome, plain.reasons], "a concern changes nothing about the decision");
  assert.ok(rated.comments?.pr, "a check that can't be posted holds back no comment");
  fail = false;
  await pass(1);
  assert.deepEqual(checks, ["h1 Confident · Security: concern, Correctness: worth a look"], "it is tried again, and a report without ratings posts none");
  await pass(2);
  assert.equal(checks.length, 1, "once per head and text");
  head = "h2";
  await pass(3);
  assert.deepEqual(checks.slice(1), ["h2 Confident · Security: concern, Correctness: worth a look"], "a new head gets its own");
} finally {
  for (const name of ["rated", "plain"]) {
    const job = await read(name);
    if (!job) continue;
    await db.delete(auditLog).where(eq(auditLog.job_id, job.id));
    await db.delete(jobs).where(eq(jobs.id, job.id));
  }
  await db.delete(repoSettings).where(eq(repoSettings.repo, REPO));
}

console.log("confidence regressions passed");
process.exit(0);
