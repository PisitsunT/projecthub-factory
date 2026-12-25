import "./test-guard";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

// What a task has to say before it starts, the kind a GitHub issue's labels give it, and the kind's
// playbook reaching the agent of every attempt.

const OWNER = "owner@example.com";
process.env.FACTORY_OWNER_EMAILS = OWNER;

const { and, eq, inArray, isNull } = await import("drizzle-orm");
const { db } = await import("../db/client");
const { intents, jobs, taskComments, tasks } = await import("../db/schema");
const { applyIssueChange } = await import("../lib/issue-intake");
const { createJob } = await import("../lib/new-job");
const { kindSection } = await import("../lib/playbook");
const { repoSettings } = await import("../db/schema");
const { jobId, panelSource, parseJob, SOURCES } = await import("../lib/sources");
const { backlogTask, cancelTask, editTask, finishTask, startTask } = await import("../lib/task-actions");
const { KIND_LABELS, kindFromLabels, missingToStart, repoProblem, saysDoneWhen, TASK_KINDS } = await import("../lib/task-kinds");
const { mergeOnGithub } = await import("../lib/trusted-checks");
const ops = await import("../runner/ops");

const KIND = "Pick what kind of work it is.";
const TEXT = "Describe the work.";
const DONE = "Say when it is done.";

// The rules
assert.deepEqual(missingToStart({ description: " " }), [KIND, TEXT]);
for (const kind of ["bug", "feature"] as const) {
  assert.deepEqual(missingToStart({ kind, description: "Text" }), [DONE], `a ${kind} says when it is done`);
  assert.deepEqual(missingToStart({ kind, description: "Text", done_when: "  " }), [DONE], "blank says nothing");
  assert.deepEqual(missingToStart({ kind, description: "Text", done_when: "It shows 3" }), []);
}
for (const kind of ["refactor", "chore", "docs"] as const) assert.deepEqual(missingToStart({ kind, description: "Text" }), [], `a ${kind}'s playbook says when it is done`);
for (const heading of ["## Done when", "### Acceptance criteria", "**Expected behavior**", "# expected behaviour", "## ผลที่คาดหวัง", "## เสร็จเมื่อ"]) {
  assert.ok(saysDoneWhen({ description: `Text\n\n${heading}\n\nIt works` }), `${heading} in the description counts`);
}
assert.ok(!saysDoneWhen({ description: "It is done when I say so" }), "the words in a sentence don't");

// Labels
assert.deepEqual([["factory", "bug"], ["Enhancement"], ["type: docs"], ["kind/chore"], ["documentation", "docs"]].map(kindFromLabels), ["bug", "feature", "docs", "chore", "docs"]);
assert.deepEqual([["factory"], [], ["bug", "enhancement"]].map(kindFromLabels), [undefined, undefined, undefined], "no kind, or two, is left to a person");

// Repositories
const registry = [
  { repo: "o/app", display_name: null, enabled: true, is_default: true },
  { repo: "o/off", display_name: null, enabled: false, is_default: false },
];
const asks = (repository: string[]) => repoProblem({ overrides: { harness: [], runsOn: [], repository } }, registry);
assert.deepEqual([asks([]), asks(["app"])], [null, null]);
for (const repository of [["o/off"], ["nope"], ["app", "off"]]) assert.match(asks(repository)!, /^Pick another repository/);

// A pull request only a person can merge
assert.equal(mergeOnGithub(["src/a.ts", "docs/.github/workflows.md"]), null);
assert.match(mergeOnGithub(["src/a.ts", ".github/workflows/ci.yml"])!, /\.github\/workflows\/ci\.yml.*merge it on GitHub/);

// Playbooks
for (const kind of TASK_KINDS) {
  const section = kindSection(kind);
  assert.ok(section.startsWith(`## Kind of work: ${KIND_LABELS[kind]}\n`));
  assert.ok(section.length > 400, `${kind} has a playbook of its own`);
}

const user = async () => ({ email: OWNER, emailVerified: true });
const newJob = { harnesses: async () => null, registry: async () => registry as never };
const deps = { db, user, newJob } as never;
const filing = { ...newJob, user, file: (d: never, by: string) => panelSource().file!(d, by) } as never;
const claim = () => ops.claim({ sources: [SOURCES.board] as never, repos: async () => ["o/app"] as never, registry: async () => registry as never });
const made: string[] = [];
const file = async (extra: object) => {
  const requestId = randomUUID();
  made.push(requestId);
  const outcome = await createJob(filing, { title: "A kind task", description: "Text", requestId, ...extra });
  assert.ok(outcome.ok, JSON.stringify(outcome));
  return { id: requestId, key: outcome.identifier, job: jobId("board", requestId), missing: outcome.missing };
};
const taskOf = async (id: string) => (await db.select().from(tasks).where(eq(tasks.id, id)))[0]!;
const claimsOf = (id: string) => db.select().from(intents).where(and(eq(intents.kind, "claim"), eq(intents.job_id, jobId("board", id)), isNull(intents.handled_at)));
const ISSUE = "https://github.com/o/kinds/issues/1";

try {
  // Start now without enough waits in the backlog, and Start refuses until it is filled in
  const vague = await file({ kind: "feature" });
  assert.deepEqual(vague.missing, [DONE]);
  assert.equal((await taskOf(vague.id)).status, "backlog", "kept, not started");
  assert.equal((await claimsOf(vague.id)).length, 0);
  const refused = await startTask(deps, vague.id);
  assert.deepEqual(refused, { ok: false, message: `${vague.key} can't start yet. ${DONE}` });
  assert.ok(!(await claim()).claimed.includes(vague.key), "no runner takes it");
  const edit = { title: "A kind task", description: "Text", kind: "feature", doneWhen: "The list shows 3" };
  assert.ok((await editTask(deps, vague.id, edit)).ok);
  assert.ok((await startTask(deps, vague.id)).ok);
  const emptied = await editTask(deps, vague.id, { ...edit, doneWhen: "" });
  assert.equal(emptied.ok, false, "a task a runner may take can't lose what let it start");
  assert.equal((await taskOf(vague.id)).done_when, "The list shows 3");
  assert.ok((await backlogTask(deps, vague.id)).ok);
  assert.ok((await editTask(deps, vague.id, { ...edit, doneWhen: "" })).ok, "in the backlog it may");
  assert.equal((await taskOf(vague.id)).done_when, null);

  // A task for a repo that was switched off
  await db.update(tasks).set({ done_when: "x", overrides: { harness: [], runsOn: [], repository: ["o/off"] } }).where(eq(tasks.id, vague.id));
  assert.match((await startTask(deps, vague.id)).message, /Pick another repository: o\/off/, "it doesn't run in the default repo instead");

  // The kind and Done when reach the agent, on a retry too
  const bug = await file({ kind: "bug", doneWhen: "The total is 3" });
  assert.equal(bug.missing, undefined);
  assert.ok((await claim()).claimed.includes(bug.key));
  const jobOf = async () => parseJob((await db.select().from(jobs).where(eq(jobs.id, bug.job)))[0]!);
  const message = ops.launchMessage(await jobOf());
  assert.match(message, /## Done when\n\nThe total is 3/);
  assert.ok(message.includes(kindSection("bug")));
  await db.update(jobs).set({ stage: "failed" }).where(eq(jobs.id, bug.job));
  await db.update(tasks).set({ status: "failed" }).where(eq(tasks.id, bug.id));
  assert.ok((await backlogTask(deps, bug.id)).ok);
  assert.ok((await editTask(deps, bug.id, { title: "A kind task", description: "Text", kind: "chore" })).ok);
  assert.ok((await startTask(deps, bug.id)).ok);
  assert.ok((await claim()).claimed.includes(bug.key));
  const again = await jobOf();
  assert.deepEqual([again.attempt, again.kind], [2, "chore"], "a new attempt follows the kind the task has now");
  assert.ok(!ops.launchMessage({ ...again, kind: null } as never).includes("## Kind of work"), "a job without a kind, such as Linear's, gets no section");

  // Mark as done: not while a run is going, and back again unless it was merged
  assert.deepEqual(await finishTask(deps, bug.id), { ok: false, message: `${bug.key} has a run going. Stop it first.` });
  assert.notEqual((await taskOf(bug.id)).status, "done");
  await db.update(jobs).set({ stage: "failed", dismissed_at: null }).where(eq(jobs.id, bug.job));
  await db.update(tasks).set({ status: "failed" }).where(eq(tasks.id, bug.id));
  assert.deepEqual(await finishTask(deps, bug.id), { ok: true, message: `${bug.key} is done.` });
  assert.equal((await taskOf(bug.id)).status, "done");
  assert.ok((await jobOf()).dismissed_at, "the failed attempt leaves the inbox");
  const said = await db.select().from(taskComments).where(and(eq(taskComments.task_id, bug.id), eq(taskComments.body, "Marked as done.")));
  assert.deepEqual(said.map((c) => c.author), [OWNER], "the activity says who did");
  assert.equal((await finishTask(deps, bug.id)).ok, false, "once");
  assert.ok((await backlogTask(deps, bug.id)).ok, "a wrong click is taken back");
  // A runner that claimed it at the same moment is told to stop.
  assert.ok((await startTask(deps, bug.id)).ok);
  assert.ok((await finishTask(deps, bug.id)).ok, "also one waiting for a runner");
  assert.equal((await claimsOf(bug.id)).length, 0, "which no runner is asked to take any more");
  assert.deepEqual((await SOURCES.board.stopWanted!([await jobOf()] as never)).map((s) => s.reason), ["the task was marked done on the Board"]);
  await db.update(jobs).set({ stage: "merged" }).where(eq(jobs.id, bug.job));
  assert.match((await backlogTask(deps, bug.id)).message, /was merged/, "merged work doesn't run again");
  const dropped = await file({ kind: "chore", backlog: true });
  assert.ok((await cancelTask(deps, dropped.id)).ok);
  assert.equal((await finishTask(deps, dropped.id)).ok, false, "a canceled task goes back to the backlog first");

  // GitHub issues
  await db.insert(repoSettings).values({ repo: "o/kinds", updated_at: new Date(), updated_by: OWNER });
  const issue = { repo: "o/kinds", url: ISSUE, title: "Issue", body: "Text", author: "a" };
  const byUrl = async () => (await db.select().from(tasks).where(eq(tasks.issue_url, ISSUE)))[0]!;
  await applyIssueChange(db, { kind: "import", issue: { ...issue, labels: ["factory", "bug"] }, relabeled: true });
  assert.equal((await byUrl()).kind, "bug");
  await applyIssueChange(db, { kind: "withdraw", url: ISSUE });
  await applyIssueChange(db, { kind: "import", issue: { ...issue, labels: ["factory"] }, relabeled: true });
  assert.deepEqual([(await byUrl()).status, (await byUrl()).kind], ["backlog", "bug"], "coming back without a kind label keeps the one it had");
} finally {
  // Every script shares one database, and a job left queued is another script's to launch.
  const ids = made.map((id) => jobId("board", id));
  await db.delete(intents).where(inArray(intents.job_id, ids));
  await db.delete(jobs).where(inArray(jobs.id, ids));
  await db.delete(taskComments).where(inArray(taskComments.task_id, made));
  await db.delete(tasks).where(inArray(tasks.id, made));
  await db.delete(tasks).where(eq(tasks.issue_url, ISSUE));
  await db.delete(repoSettings).where(eq(repoSettings.repo, "o/kinds"));
}
console.log("task kinds regressions passed");
process.exit(0);
