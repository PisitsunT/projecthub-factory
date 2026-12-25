import "./test-guard";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq, inArray, like } from "drizzle-orm";

// What a task is called: the triggers of migration 0049 number tasks per repository, by a prefix each
// repository has to itself, and a key stays what it was when the task was filed.

const OWNER = "owner@example.com";
process.env.FACTORY_ADMIN_EMAILS = OWNER;

const { db } = await import("../db/client");
const { jobs, repoSettings, taskCounters, tasks } = await import("../db/schema");
const { linearJob } = await import("./fixtures");
const { parseBranch, attemptBranch } = await import("../lib/factory");
const { applyIssueChange } = await import("../lib/issue-intake");
const repos = await import("../lib/repositories");
const { board } = await import("../lib/sources/board");
const { jobId } = await import("../lib/sources");
const { NO_OVERRIDES } = await import("../lib/ticket-overrides");

const NS = "zq-keys";
const R = { big: `${NS}/zeta-quill-app`, twin: `${NS}-two/zeta-quill-app`, word: `${NS}/zquux`, odd: `${NS}/123`, task: `${NS}/task`, linear: `${NS}/zorro-yak` };
const made: string[] = [];
const [before] = await db.select({ repo: repoSettings.repo }).from(repoSettings).where(eq(repoSettings.is_default, true));
const clean = async () => {
  if (made.length > 0) await db.delete(tasks).where(inArray(tasks.id, made));
  await db.delete(jobs).where(like(jobs.external_id, `${NS}-%`));
  await db.delete(repoSettings).where(like(repoSettings.repo, `${NS}%`));
  await db.delete(taskCounters).where(inArray(taskCounters.prefix, ["ZQA", "ZQA2", "NEW", "ZQUU"]));
};
await clean();

const prefixOf = async (repo: string) => (await db.select().from(repoSettings).where(eq(repoSettings.repo, repo)))[0]!.task_prefix;
const taskOf = async (id: string) => (await db.select().from(tasks).where(eq(tasks.id, id)))[0]!;
const file = async (repo?: string, requestId: string = randomUUID()) => {
  made.push(requestId);
  return (await board.file!({ requestId, title: "T", description: "D", backlog: true, labels: repo ? [{ group: repos.REPOSITORY_GROUP, name: repo }] : [] }, OWNER)).key;
};
const save = (repo: string, taskPrefix?: string) =>
  repos.saveRepository(
    {
      user: async () => ({ email: OWNER, emailVerified: true }),
      registry: () => repos.readRegistry(db),
      harnesses: async () => null,
      branchExists: async () => true,
      save: (choice, by) => repos.writeRepository(db, choice, by, new Date()),
    },
    { repo, displayName: repo, enabled: true, provider: null, execution: null, autonomy: "off", requireBugbot: true, baseBranch: "", taskPrefix },
  );
const refusal = async (outcome: ReturnType<typeof save>) => {
  const said = await outcome;
  return said.ok ? "saved" : said.message;
};

try {
  await db.update(repoSettings).set({ is_default: false }).where(eq(repoSettings.is_default, true));

  // --- with no repository to go to, a task is named by its number over all tasks
  const loose = randomUUID();
  const looseKey = await file(undefined, loose);
  assert.equal(looseKey, `TASK-${(await taskOf(loose)).number}`);

  // --- each repository gets a prefix nothing else has
  await db.insert(jobs).values(linearJob(`${NS}-1`, "ZY-1"));
  await repos.registerRepos(db, [R.big, R.twin, R.word, R.odd, R.task, R.linear], "runner", new Date());
  assert.deepEqual(await Promise.all(Object.values(R).map(prefixOf)), ["ZQA", "ZQA2", "ZQUU", "REPO", "TASK2", "ZY2"], "initials, a word's start, and a number where the name is taken, reserved or another source's");

  // --- numbers count per repository
  assert.deepEqual([await file(R.big), await file(R.word), await file(R.big), await file(R.word)], ["ZQA-1", "ZQUU-1", "ZQA-2", "ZQUU-2"]);
  await repos.writeDefaultRepo(db, R.big, OWNER, new Date());
  assert.equal(await file(), "ZQA-3", "a task that names no repository is the default one's");
  assert.equal(await file("nothing-by-this-name"), "ZQA-4", "as is one that names none the factory knows");
  assert.deepEqual(parseBranch(attemptBranch("ZQA2-1", 2)), { key: "ZQA2-1", attempt: 2 }, "a branch still names its task");

  // --- filing the same thing again uses up no number
  const once = randomUUID();
  assert.deepEqual([await file(R.big, once), await file(R.big, once), await file(R.big)], ["ZQA-5", "ZQA-5", "ZQA-6"]);
  const issue = { repo: R.big, url: `https://github.com/${R.big}/issues/1`, title: "I", body: "", author: "someone", labels: [] };
  assert.equal(await applyIssueChange(db, { kind: "import", issue, relabeled: false }), "imported");
  const [imported] = await db.select().from(tasks).where(eq(tasks.issue_url, issue.url));
  made.push(imported!.id);
  assert.equal(imported!.key, "ZQA-7", "an imported issue is numbered alike");
  for (let i = 0; i < 3; i++) assert.equal(await applyIssueChange(db, { kind: "import", issue, relabeled: false }), null);
  assert.equal(await file(R.big), "ZQA-8", "however often the issue is read");

  // --- at once
  const many = await Promise.all(Array.from({ length: 8 }, () => file(R.word)));
  assert.deepEqual(many.map((key) => Number(key.split("-")[1])).sort((a, b) => a - b), [3, 4, 5, 6, 7, 8, 9, 10], "tasks filed at once get a number each");

  // --- a filed task keeps its key
  await db.update(tasks).set({ overrides: { ...NO_OVERRIDES, repository: [R.word] } }).where(eq(tasks.id, once));
  assert.equal((await taskOf(once)).key, "ZQA-5", "also when it moves to another repository");
  assert.equal(await refusal(save(R.big, " new ")), "saved");
  assert.deepEqual([(await taskOf(once)).key, await file(R.big)], ["ZQA-5", "NEW-1"], "a new prefix is for new tasks");
  assert.equal(await refusal(save(R.big)), "saved");
  assert.equal(await prefixOf(R.big), "NEW", "a form that says nothing about the prefix leaves it");
  assert.equal(await refusal(save(R.word, "ZQA")), "saved");
  assert.equal(await file(R.word), "ZQA-9", "a prefix goes on counting under another repository, so no key comes twice");

  // --- prefixes that would make two things share a key
  assert.equal(await refusal(save(R.word, "NEW")), `${R.big} already uses the task prefix NEW.`);
  for (const reserved of ["task", "GH", "FAC"]) assert.match(await refusal(save(R.word, reserved)), /uses that task prefix itself/);
  for (const bad of ["", "1A", "A-B", "ก", "ABCDEFGHIJK"]) assert.match(await refusal(save(R.word, bad)), /1 to 10 letters and digits/, bad);
  assert.match(await refusal(save(R.word, "ZY")), /ZY-1 already uses the task prefix ZY/, "nor one of another source's keys");
  assert.equal(await prefixOf(R.word), "ZQA");

  // --- the key a runner is offered is the task's
  await db.update(tasks).set({ status: "ready" }).where(eq(tasks.id, once));
  const offered = (await board.ready()).find((d) => d.externalId === once)!;
  assert.deepEqual([offered.key, offered.url.endsWith("/tasks/ZQA-5"), jobId("board", once)], ["ZQA-5", true, `board:${once}`]);

  console.log("task keys regressions passed");
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  await clean();
  if (before) await repos.writeDefaultRepo(db, before.repo, "test", new Date());
  process.exit(process.exitCode ?? 0);
}
