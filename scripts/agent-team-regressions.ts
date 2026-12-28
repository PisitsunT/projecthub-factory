import "./test-guard";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

// An agent team on a task: the form's default, the writer's launch, the team's playbook reaching the
// writer of every attempt, and a merge only once the reviewer and the tester passed the head.

const OWNER = "owner@example.com";
process.env.FACTORY_OWNER_EMAILS = OWNER;

const { eq, inArray } = await import("drizzle-orm");
const { db } = await import("../db/client");
const { events, intents, jobs, runs, taskComments, tasks } = await import("../db/schema");
const { conflictMessage } = await import("../lib/conflicts");
const { eventSchema } = await import("../lib/events");
const { attemptBranch } = await import("../lib/factory");
const { ingest } = await import("../lib/ingest");
const { agentTeamSchema, defaultTeam, teamReasons } = await import("../lib/agent-team");
const { parseAssessment } = await import("../lib/assessment");
const { decideMerge } = await import("../lib/merge-decision");
const { createJob } = await import("../lib/new-job");
const { agentTeamSection, kindSection } = await import("../lib/playbook");
const { launchVersion } = await import("../lib/playbook-version");
const { jobId, panelSource, parseJob, SOURCES } = await import("../lib/sources");
const { backlogTask, editTask, startTask } = await import("../lib/task-actions");
const ops = await import("../runner/ops");
const { planLaunch } = await import("../runner/overrides");

const model = (slug: string) => ({ slug, name: slug });
const claude = { id: "claude", name: "Claude Code", driver: "claudeAgent", enabled: true, models: [model("claude-sonnet"), model("claude-opus"), model("claude-haiku")] };
const codex = { id: "codex", name: "Codex", driver: "codex", enabled: true, models: [model("gpt"), model("gpt-mini")] };
const harnesses = [codex, claude] as never;
const on = (provider: string, slug: string) => ({ provider, model: slug });
const team = { writer: on("claude", "claude-sonnet"), reviewer: on("claude", "claude-opus"), tester: on("claude", "claude-haiku") };

// The team
assert.ok(agentTeamSchema.safeParse({ ...team, tester: team.reviewer }).success, "two roles may share a model");
assert.deepEqual(defaultTeam(harnesses), team, "the harness with the preferred models");
assert.deepEqual(defaultTeam([codex] as never), { writer: on("codex", "gpt"), reviewer: on("codex", "gpt"), tester: on("codex", "gpt") }, "else the first model");
assert.equal(defaultTeam([{ ...claude, enabled: false }, { ...codex, models: [] }] as never), null);

// The verdicts
const HEAD = "a".repeat(40);
const verdict = (role: "reviewer" | "tester", extra: object = {}) => ({ role, model: team[role].model, sha: HEAD, passed: true, summary: "Looked.", ...extra });
const passed = [verdict("reviewer"), verdict("tester")];
assert.deepEqual(teamReasons(team, passed, HEAD), []);
assert.deepEqual(teamReasons(null, undefined, HEAD), [], "no team, no reasons");
assert.deepEqual(teamReasons(team, [verdict("reviewer")], HEAD), ["The agent reported no verdict from the tester."]);
assert.deepEqual(teamReasons(team, [verdict("reviewer", { passed: false }), verdict("tester")], HEAD), ["The reviewer didn't pass it: Looked."]);
assert.deepEqual(teamReasons(team, [verdict("reviewer"), verdict("tester", { sha: "b".repeat(40) })], HEAD), ["The tester checked bbbbbbb, not the latest commit aaaaaaa."]);
assert.deepEqual(teamReasons(team, [verdict("reviewer", { model: "claude-haiku" }), verdict("tester")], HEAD), ["The reviewer ran on claude-haiku, not claude-opus."]);

// The assessment and the merge
const assessment = { recommendation: "merge", interpretation: "Read.", assumptions: [], confidence: { confident: true } };
assert.deepEqual(parseAssessment({ ...assessment, team: passed })?.team, passed);
const decide = (withTeam: typeof team | null, report: unknown) =>
  decideMerge({
    policy: { autonomy: "auto", requireBugbot: false },
    assessment: parseAssessment(report),
    team: withTeam,
    labels: [],
    pr: { headSha: HEAD, mergeable: "mergeable", checks: "success", bugbot: { review: { state: "reviewed" }, findings: [] }, files: [], secrets: { found: null, unread: null } },
    headSeenAt: 0,
    now: 0,
    evidence: { state: "verified", sha: HEAD, passed: 1, total: 1, producer: "runner" },
    runner: { kind: "available" },
    trustEdits: [],
    browser: false,
  } as never);
assert.equal(decide(team, { ...assessment, team: passed }).outcome, "merge");
assert.equal(decide(null, assessment).outcome, "merge");
assert.deepEqual(decide(team, assessment), { outcome: "handover", reasons: ["The agent reported no verdict from the reviewer.", "The agent reported no verdict from the tester."] });
assert.deepEqual(decide(team, null), { outcome: "handover", reasons: ["The agent didn't report an assessment."] });

// The writer's launch
const can = { local: true, checkout: true, modal: null, box: null, claude: true, codexSlot: true, driverOf: () => "claudeAgent", codexModel: "gpt" };
const settings = { harness: { ...on("codex", "gpt"), from: "settings" }, execution: "local" } as never;
const none = { harness: [] as string[], runsOn: [], repository: [] };
const plan = (overrides: typeof none, writer?: typeof team.writer) => planLaunch(overrides, settings, harnesses, can, writer);
assert.deepEqual(plan(none, team.writer), { kind: "launch", execution: "local", harness: team.writer, ticket: null });
assert.deepEqual(plan({ ...none, harness: ["Codex"] }, team.writer), plan(none, team.writer), "the writer beats a Harness label");
assert.deepEqual(plan({ ...none, harness: ["Gone"] }, team.writer), plan(none, team.writer), "and says nothing about the label");
assert.deepEqual(plan(none, on("claude", "claude-gone")), {
  kind: "launch",
  execution: "local",
  harness: on("codex", "gpt"),
  ticket: { notes: ["No machine reports the writer's model claude-gone on Claude Code, so it runs on gpt on Codex."] },
});
assert.deepEqual(plan(none), { kind: "launch", execution: "local", harness: on("codex", "gpt"), ticket: null });

// The playbook and its version
const read = (path: string) => `${path} v1`;
assert.equal(launchVersion("f", "bug", read, false), launchVersion("f", "bug", read), "no team changes nothing");
assert.notEqual(launchVersion("f", "bug", read, true), launchVersion("f", "bug", read));
assert.notEqual(launchVersion("f", "bug", (p) => (p === "agent-team.md" ? "v2" : read(p)), true), launchVersion("f", "bug", read, true), "an edit to the team's playbook is another version");
const section = agentTeamSection(team);
for (const [role, slug] of [["Writer", "claude-sonnet"], ["Reviewer", "claude-opus"], ["Tester", "claude-haiku"]]) assert.match(section, new RegExp(`- ${role}: .*\`${slug}\` \\(providerInstanceId \`claude\`\\)`));

const conflict = (withTeam: boolean) => conflictMessage("TASK-1", "https://github.com/o/r/pull/1", "factory.md", "main", withTeam);
assert.match(conflict(true), /Review and Test again/, "a merge commit outdates the verdicts");
assert.doesNotMatch(conflict(false), /Review and Test/);

const user = async () => ({ email: OWNER, emailVerified: true });
const registry = [{ repo: "o/app", display_name: null, enabled: true, is_default: true }];
const newJob = { harnesses: async () => harnesses, registry: async () => registry as never };
const deps = { db, user, newJob } as never;
const filing = { ...newJob, user, file: (d: never, by: string) => panelSource().file!(d, by) } as never;
const claim = () => ops.claim({ sources: [SOURCES.board] as never, repos: async () => ["o/app"] as never, registry: async () => registry as never });
const made: string[] = [];
const sessions: string[] = [];
const fields = { title: "A team task", description: "Text", kind: "chore" };

try {
  const id = randomUUID();
  made.push(id);
  const unknown = await createJob(filing, { ...fields, requestId: id, agentTeam: { ...team, tester: on("claude", "claude-gone") } });
  assert.deepEqual(unknown, { ok: false, status: 400, message: "No machine reports the tester's model claude-gone on an enabled harness claude." });
  const filed = await createJob(filing, { ...fields, requestId: id, backlog: true, agentTeam: team });
  assert.ok(filed.ok, JSON.stringify(filed));
  const key = filed.identifier;
  const taskOf = async () => (await db.select().from(tasks).where(eq(tasks.id, id)))[0]!;
  const jobOf = async () => parseJob((await db.select().from(jobs).where(eq(jobs.id, jobId("board", id))))[0]!);
  assert.deepEqual((await taskOf()).agent_team, team);

  /** Fails the run, edits the task and has a runner take it again. */
  const retry = async (agentTeam?: typeof team) => {
    await db.update(jobs).set({ stage: "failed" }).where(eq(jobs.id, jobId("board", id)));
    await db.update(tasks).set({ status: "failed" }).where(eq(tasks.id, id));
    assert.ok((await backlogTask(deps, id)).ok);
    assert.ok((await editTask(deps, id, { ...fields, agentTeam })).ok);
    assert.ok((await startTask(deps, id)).ok);
    assert.ok((await claim()).claimed.includes(key));
    return jobOf();
  };

  assert.ok((await startTask(deps, id)).ok);
  assert.ok((await claim()).claimed.includes(key));
  const first = await jobOf();
  assert.deepEqual(first.agent_team, team);
  const message = ops.launchMessage(first);
  assert.ok(message.includes(agentTeamSection(team)));
  assert.ok(message.indexOf(kindSection("chore")) < message.indexOf("## Agent team"), "after the kind of work");

  // A reviewer started as a T3 thread is a session on the same branch, and doesn't take the job over.
  const start = (sessionId: string, t3ThreadId: string) =>
    ingest(db, [eventSchema.parse({ kind: "session_start", eventId: `${sessionId}-start`, sessionId, at: Date.now(), cwd: "/tmp/x", branch: attemptBranch(key, first.attempt), t3ThreadId })]);
  sessions.push(`${id}-writer`, `${id}-reviewer`);
  // Nor when the writer's harness opens no session: the runner bound its thread.
  await db.update(jobs).set({ t3_thread_id: "thread-writer" }).where(eq(jobs.id, first.id));
  await start(`${id}-reviewer`, "thread-reviewer");
  const unopened = await jobOf();
  assert.deepEqual([unopened.session_id, unopened.t3_thread_id], [null, "thread-writer"]);
  await start(`${id}-writer`, "thread-writer");
  await start(`${id}-reviewer`, "thread-reviewer");
  const linked = await jobOf();
  assert.deepEqual([linked.session_id, linked.t3_thread_id], [`${id}-writer`, "thread-writer"]);

  const other = { ...team, reviewer: on("codex", "gpt") };
  assert.deepEqual((await retry(other)).agent_team, other, "a new attempt gets the team the task has now");

  // An unchanged team is saved while its machine is off; a new one isn't.
  const off = { db, user, newJob: { ...newJob, harnesses: async () => null } } as never;
  await db.update(jobs).set({ stage: "failed" }).where(eq(jobs.id, jobId("board", id)));
  assert.ok((await editTask(off, id, { ...fields, agentTeam: other })).ok);
  assert.equal((await editTask(off, id, { ...fields, agentTeam: team })).ok, false);

  const alone = await retry();
  assert.equal(alone.agent_team, null);
  assert.ok(!ops.launchMessage(alone).includes("## Agent team"));
} finally {
  // Every script shares one database, and a job left queued is another script's to launch.
  const ids = made.map((id) => jobId("board", id));
  await db.delete(runs).where(inArray(runs.session_id, sessions));
  await db.delete(events).where(inArray(events.session_id, sessions));
  await db.delete(intents).where(inArray(intents.job_id, ids));
  await db.delete(jobs).where(inArray(jobs.id, ids));
  await db.delete(taskComments).where(inArray(taskComments.task_id, made));
  await db.delete(tasks).where(inArray(tasks.id, made));
}
console.log("agent team regressions passed");
process.exit(0);
