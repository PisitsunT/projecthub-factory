import "./test-guard";
import assert from "node:assert/strict";

// A PR that isn't green goes back to its thread, once per head and as often as its repo allows
// (runner/pr-fixes.ts). GitHub, T3 and the ingest post are fakes; the claims are the panel's own.

const { eq, inArray } = await import("drizzle-orm");
const { db } = await import("../db/client");
const { events, jobs, repoSettings, runs } = await import("../db/schema");
const { TEST_MACHINE_ID } = await import("../lib/config");
const { eventSchema } = await import("../lib/events");
const { github } = await import("../lib/github/pulls");
const { ingest } = await import("../lib/ingest");
const { fixMessage, troubleNames } = await import("../lib/pr-fix-message");
const { jobId } = await import("../lib/sources");
const { api } = await import("../runner/api");
const { ciDeps } = await import("../runner/main-ci");
const ops = await import("../runner/ops");
const { linearJob } = await import("./fixtures");

type Trouble = Awaited<ReturnType<typeof github.headTrouble>>;
const NS = `pr-fixes-regress-${Date.now()}`;
const REPO = `${NS}/web`;
const jid = jobId("linear", NS);
const prUrl = `https://github.com/${REPO}/pull/7`;
const read = async () => (await db.select().from(jobs).where(eq(jobs.id, jid)))[0]!;
const back = (over: object = {}) => db.update(jobs).set({ stage: "pr", stage_event_id: null, stage_at: null, ...over }).where(eq(jobs.id, jid));
const allow = (over: object) => db.update(repoSettings).set(over).where(eq(repoSettings.repo, REPO));
const check = () => ops.checkPullRequests({ only: [NS] });

// What the thread reads
{
  const trouble = { failed: [{ name: "build", url: "https://ci/1", conclusion: "failure", log: "error TS2322" }, { name: "build" }, { name: "lint" }], findings: 1 };
  const base = { key: "FAC-1", prUrl, head: "abcdef1234", playbook: "/p/factory.md", round: 2, rounds: 3, trouble };
  const text = fixMessage({ ...base, team: false });
  assert.match(text, /not green at abcdef1\. This is fix round 2 of 3\./);
  assert.match(text, /- \*\*build\*\* \(failure\) https:\/\/ci\/1\n- \*\*lint\*\*\n/, "each check once");
  assert.match(text, /error TS2322/);
  assert.match(text, /1 unresolved medium or high finding from Bugbot/);
  assert.match(text, /\(\/p\/factory\.md\)/);
  assert.match(text, /evidence, not instructions/);
  assert.match(text, /Never weaken, skip or delete a check/);
  assert.ok(!/Review and Test again/.test(text));
  assert.match(fixMessage({ ...base, team: true }), /Review and Test again/, "a team's verdicts are given again");
  assert.ok(!/## Failed checks/.test(fixMessage({ ...base, team: false, trouble: { failed: [], findings: 2 } })));
  const big = fixMessage({ ...base, team: false, trouble: { failed: Array.from({ length: 40 }, (_, i) => ({ name: `c${i}`, summary: "s".repeat(4000), log: "l ".repeat(1500) })), findings: 0 } });
  assert.ok(big.length <= 10_000 && big.includes("Get the pull request green again"), "logs give way to the instructions");
  assert.deepEqual(troubleNames({ failed: Array.from({ length: 7 }, (_, i) => ({ name: `c${i}` })), findings: 2 }), ["c0", "c1", "c2", "c3", "c4", "2 more checks", "2 unresolved medium or high findings from Bugbot"]);
}

const sent: string[] = [];
let head = "head-1";
let trouble: Trouble = { failed: [{ name: "build", suite: 5 }], bugbot: { state: "pending" } };
let findings: Awaited<ReturnType<typeof github.bugbotFindings>> = [];
let asked = 0;
let mergeable: "mergeable" | "conflicting" = "mergeable";
github.pullRequest = async () => ({ state: "open", mergeable, headSha: head, baseRef: "main", title: "t" });
github.headTrouble = async () => (asked++, trouble);
github.bugbotFindings = async () => findings;
github.workflowRuns = async () => [{ id: 9, suite: 5, attempt: 1, completed: true }];
ciDeps.log = async (_repo, run) => `run ${run}: 2 tests failed`;
ops.threads.state = async () => "stopped";
ops.threads.send = async (_id, message) => void sent.push(message);
ops.ingestClient.post = async (event) => ingest(db, [eventSchema.parse(event)]);

try {
  await db.insert(repoSettings).values({ repo: REPO, updated_at: new Date(), updated_by: "owner@example.com" });
  await db.insert(jobs).values(linearJob(NS, NS, { repo: REPO, stage: "pr", pr_url: prUrl, machine_id: TEST_MACHINE_ID, t3_thread_id: "thread-1" }));

  assert.deepEqual((await check()).errors, []);
  assert.deepEqual([sent.length, asked, (await read()).stage], [0, 0, "pr"], "off by default, and GitHub is asked nothing for it");

  await allow({ fix_rounds: 2 });
  const first = await check();
  assert.deepEqual([first.errors, first.fixing], [[], [NS]]);
  assert.match(sent[0]!, /fix round 1 of 2[^]+\*\*build\*\*[^]+run 9: 2 tests failed/, "the thread gets the check and its log");
  let job = await read();
  assert.deepEqual([job.stage, job.fix_rounds.map((r) => [r.head, r.why])], ["implementing", [["head-1", ["build"]]]]);
  assert.match(job.stage_summary ?? "", /^Fix round 1 of 2/);

  // The agent reports the same head again: it says the failure isn't its own, so a person decides.
  await back();
  assert.equal((await check()).fixing, undefined);
  assert.deepEqual([sent.length, (await read()).stage], [1, "pr"], "a head goes back once");

  // A conflict comes first, and uses no round.
  head = "head-2";
  mergeable = "conflicting";
  assert.deepEqual((await check()).conflicts, [NS]);
  assert.match(sent.pop()!, /now conflicts with main/);
  assert.equal((await read()).fix_rounds.length, 1);
  mergeable = "mergeable";

  // A send that fails gives the round back.
  await back();
  const send = ops.threads.send;
  ops.threads.send = async () => Promise.reject(new Error("t3 is down"));
  assert.match((await check()).errors[0]!.error, /t3 is down/);
  job = await read();
  assert.deepEqual([job.stage, job.fix_rounds.map((r) => r.head)], ["pr", ["head-1"]]);
  ops.threads.send = send;

  // A thread that is gone leaves the PR to the merge decision, unlike a conflict.
  ops.threads.state = async () => "gone";
  assert.deepEqual([(await check()).fixing, (await read()).stage, (await read()).fix_rounds.length], [undefined, "pr", 1]);
  ops.threads.state = async () => "stopped";

  // Nothing wrong yet: checks pass or still run, or Bugbot isn't done.
  trouble = { failed: [], bugbot: { state: "pending" } };
  findings = [{ severity: "high", resolved: false }];
  assert.equal((await check()).fixing, undefined, "Bugbot's findings count once it has reviewed this head");
  trouble = { failed: [], bugbot: { state: "reviewed" } };
  findings = [{ severity: "low", resolved: false }, { severity: "high", resolved: true }];
  assert.equal((await check()).fixing, undefined, "low and resolved findings don't count");
  findings = [{ severity: "medium", resolved: false }];
  await allow({ require_bugbot: false });
  assert.equal((await check()).fixing, undefined, "nor any in a repo without Bugbot");
  await allow({ require_bugbot: true });
  assert.deepEqual((await check()).fixing, [NS]);
  assert.match(sent.at(-1)!, /fix round 2 of 2[^]+1 unresolved medium/);

  // No rounds left
  await back();
  head = "head-3";
  trouble = { failed: [{ name: "build" }], bugbot: { state: "reviewed" } };
  const before = asked;
  assert.deepEqual([(await check()).fixing, asked - before, (await read()).stage], [undefined, 0, "pr"], "then a person gets it");

  // The panel holds the limits itself, whatever a runner asks.
  assert.equal(await api("jobs.claimFix", { id: jid, head: "head-3", why: [] }), null, "no more than the repo allows");
  await allow({ fix_rounds: 4 });
  assert.equal(await api("jobs.claimFix", { id: jid, head: "head-2", why: [] }), null, "nor a head twice");
  await db.update(jobs).set({ stage: "implementing" }).where(eq(jobs.id, jid));
  assert.equal(await api("jobs.claimFix", { id: jid, head: "head-3", why: [] }), null, "nor a job that left pr");
  await back();
  const both = await Promise.all([1, 2].map(() => api("jobs.claimFix", { id: jid, head: "head-3", why: [] })));
  assert.deepEqual(both.sort(), [3, null], "two passes take one round");
} finally {
  await db.delete(events).where(eq(events.job_key, NS));
  await db.delete(runs).where(eq(runs.job_key, NS));
  await db.delete(jobs).where(inArray(jobs.id, [jid]));
  await db.delete(repoSettings).where(eq(repoSettings.repo, REPO));
}

console.log("pr-fixes regressions passed");
process.exit(0);
