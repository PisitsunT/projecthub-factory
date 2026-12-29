import "./test-guard";
import assert from "node:assert/strict";

// A repo that takes them gets a task to delete stale tests now and then: one at a time, never
// sooner than the interval, and never merged without a person (lib/test-prune.ts).

const { and, eq, inArray, like } = await import("drizzle-orm");
const { db } = await import("../db/client");
const { intents, repoSettings, tasks } = await import("../db/schema");
const { newJobSchema } = await import("../lib/new-job-schema");
const { REVIEW_LABEL } = await import("../lib/merge-decision");
const { pruneTaskId } = await import("../lib/runner-api/prune");
const { createBoardAdapter, SOURCES } = await import("../lib/sources");
const { missingToStart } = await import("../lib/task-kinds");
const { PRUNE_TAG, pruneDraft } = await import("../lib/test-prune");
const { api } = await import("../runner/api");

const DAY = 86_400_000;
const NS = "test-prune-regress";
const [BACKLOG, READY, OFF, DISABLED] = ["backlog", "ready", "off", "disabled"].map((n) => `${NS}/${n}`) as [string, string, string, string];
const now = new Date();
const later = (days: number) => new Date(now.getTime() + days * DAY);
const of = async (repo: string) => (await db.select().from(tasks)).filter((t) => t.overrides.repository.includes(repo)).sort((a, b) => a.number - b.number);
const run = (at: Date, everyDays = 7) => api("prune.file", { everyDays, at });

const clean = async () => {
  const ids = (await db.select().from(tasks)).filter((t) => t.overrides.repository.some((r) => r.startsWith(`${NS}/`))).map((t) => t.id);
  for (const id of ids) await db.delete(intents).where(like(intents.id, `panel:claim:${id}:%`));
  if (ids.length > 0) await db.delete(tasks).where(inArray(tasks.id, ids));
  await db.delete(repoSettings).where(like(repoSettings.repo, `${NS}/%`));
};

try {
  const row = (repo: string, over: object = {}) => ({ repo, updated_at: now, updated_by: "owner@example.com", ...over });
  await db.insert(repoSettings).values([row(BACKLOG, { test_prune: "backlog" }), row(READY, { test_prune: "ready" }), row(OFF), row(DISABLED, { test_prune: "ready", enabled: false })]);
  // A person's open task is no reason to wait.
  await createBoardAdapter(async () => db).file!({ requestId: crypto.randomUUID(), title: "A feature", description: "d", labels: [{ group: "Repository", name: BACKLOG }], backlog: true });

  const first = await run(now);
  assert.deepEqual([first.filed.length, first.errors], [2, []]);
  assert.deepEqual([(await of(OFF)).length, (await of(DISABLED)).length], [0, 0], "off is the default, and a disabled repo takes no work");
  const waiting = (await of(BACKLOG))[1]!;
  assert.deepEqual([waiting.status, waiting.kind, waiting.created_by], ["backlog", "chore", "projecthub-factory"]);
  assert.deepEqual(waiting.tags, [PRUNE_TAG, REVIEW_LABEL]);
  const started = (await of(READY))[0]!;
  assert.equal(started.status, "ready");
  assert.equal((await db.select().from(intents).where(like(intents.id, `panel:claim:${started.id}:%`))).length, 1, "a runner is asked to take it");
  assert.equal((await db.select().from(intents).where(like(intents.id, `panel:claim:${waiting.id}:%`))).length, 0, "a backlog task starts nothing");
  assert.ok((await SOURCES.board.labels({ external_id: started.id } as never)).includes(REVIEW_LABEL), "the merge decision reads the label that makes a person review it");

  // What the form and Start ask of a task
  const draft = pruneDraft(started.id, `o/${"x".repeat(300)}`, "ready");
  assert.ok(newJobSchema.safeParse({ title: draft.title, description: draft.description, kind: draft.kind, doneWhen: draft.doneWhen, requestId: draft.requestId }).success);
  assert.deepEqual(missingToStart(waiting), []);

  // One at a time, however long it stays open
  assert.deepEqual((await run(later(0.1))).filed, []);
  assert.deepEqual((await run(later(30))).filed, [], "nothing piles up behind an open task");

  // Saved in the panel, a task names its repo by its label
  const named = (repository: string) => db.update(tasks).set({ overrides: { ...waiting.overrides, repository: [repository] } }).where(eq(tasks.id, waiting.id));
  await named("backlog");
  assert.deepEqual((await run(later(30))).filed, [], "by the name part");
  await db.update(repoSettings).set({ display_name: "Prune Me" }).where(eq(repoSettings.repo, BACKLOG));
  await named("prune me");
  assert.deepEqual((await run(later(30))).filed, [], "by its display name");
  await db.update(repoSettings).set({ display_name: null }).where(eq(repoSettings.repo, BACKLOG));
  await named(BACKLOG);

  // And not before the interval, however the last one ended
  for (const status of ["done", "failed", "canceled"] as const) {
    await db.update(tasks).set({ status }).where(and(inArray(tasks.id, [waiting.id, started.id])));
    assert.deepEqual((await run(later(6.9))).filed, [], `${status} within the week`);
  }
  await db.update(tasks).set({ status: "in_review" }).where(eq(tasks.id, started.id));
  const second = await run(later(7.1));
  assert.equal(second.filed.length, 1, "due again, but not the one still in review");
  assert.equal((await of(BACKLOG)).length, 3);

  // Two machines whose timers meet
  await db.update(tasks).set({ status: "done" }).where(eq(tasks.id, started.id));
  await Promise.all([run(later(7.1)), run(later(7.1))]);
  assert.equal((await of(READY)).length, 2, "file one task");
  assert.equal(pruneTaskId("O/R", 7 * DAY, now), pruneTaskId("o/r", 7 * DAY, now));
  assert.notEqual(pruneTaskId("o/r", 7 * DAY, now), pruneTaskId("o/r", 7 * DAY, later(7)));
} finally {
  await clean();
}

console.log("test-prune regressions passed");
process.exit(0);
