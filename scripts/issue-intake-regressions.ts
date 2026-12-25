import "./test-guard";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";

// Labelled GitHub issues become backlog tasks: from signed deliveries to the ingest function, and
// from the runner's read of GitHub for the ones it missed.

const secret = "s3cret";
const OWNER = "owner@example.com";
process.env.GITHUB_APP_WEBHOOK_SECRET = secret;
process.env.FACTORY_OWNER_EMAILS = OWNER;

const { desc, eq } = await import("drizzle-orm");
const { default: ingestFunction } = await import("../functions/ingest/index");
const { db } = await import("../db/client");
const { intents, jobs, repoSettings, taskComments, tasks } = await import("../db/schema");
const { ensureFactoryLabel, labeledIssues } = await import("../lib/github/issues");
const { applyIssueChange, issueChange, reconcileIssues } = await import("../lib/issue-intake");
const { newJobSchema } = await import("../lib/new-job-schema");
const { readRegistry } = await import("../lib/repositories");
const { SOURCES } = await import("../lib/sources");
const { jobId } = await import("../lib/sources/shapes");
const { cancelTask, editTask, startTask } = await import("../lib/task-actions");
const { issueRef, taskBrief, taskRepo } = await import("../lib/tasks");
const { linearJob } = await import("./fixtures");
const { syncIssues } = await import("../runner/issues");
const ops = await import("../runner/ops");
const { serve } = await import("./serve");

const REPO = "o/my_app";
const at = new Date();
const repoRow = (repo: string, over: object = {}) => ({ repo, updated_at: at, updated_by: OWNER, ...over });
await db.insert(repoSettings).values([repoRow("o/default", { is_default: true }), repoRow(REPO), repoRow("o/off", { enabled: false })]);

const urlOf = (n: number, repo = REPO) => `https://github.com/${repo}/issues/${n}`;
const delivery = (action: string, n: number, over: { repo?: string; labels?: string[]; label?: string; title?: string; body?: string | null; state?: string; updatedAt?: string } = {}) => ({
  action,
  ...(over.label && { label: { name: over.label } }),
  issue: {
    html_url: urlOf(n, over.repo),
    title: over.title ?? `Issue ${n}`,
    body: over.body === undefined ? "Please fix it" : over.body,
    state: over.state ?? "open",
    ...(over.updatedAt && { updated_at: over.updatedAt }),
    user: { login: "reporter" },
    labels: (over.labels ?? ["factory"]).map((name) => ({ name })),
  },
  repository: { full_name: over.repo ?? REPO },
});
let sent = 0;
const post = async (payload: unknown, id = `issue-regress-${++sent}`) => {
  const raw = JSON.stringify(payload);
  const response = await ingestFunction.fetch(
    new Request("http://function/webhooks/github", {
      method: "POST",
      headers: { "x-github-event": "issues", "x-github-delivery": id, "x-hub-signature-256": `sha256=${createHmac("sha256", secret).update(raw).digest("hex")}` },
      body: raw,
    }),
  );
  assert.equal(response.status, 200);
  return (await response.json()) as { duplicate: boolean; intent: string | null; task?: string };
};
const labeled = (n: number, over: Parameters<typeof delivery>[2] = {}) => delivery("labeled", n, { label: "factory", ...over });
/** The issue's latest round. */
const byIssue = async (n: number, repo = REPO) => (await db.select().from(tasks).where(eq(tasks.issue_url, urlOf(n, repo))).orderBy(desc(tasks.issue_round)).limit(1))[0];

// Which deliveries mean something
assert.equal(issueChange("issues", { action: "created", installation: { id: 7 } }), null, "a payload of another shape is ignored");
assert.equal(issueChange("pull_request", labeled(1)), null);
assert.equal(issueChange("issues", delivery("labeled", 1, { label: "bug" })), null, "adding another label to a labelled issue does nothing");
assert.equal(issueChange("issues", delivery("opened", 1, { labels: ["bug"] })), null);
assert.equal(issueChange("issues", delivery("edited", 1)), null, "an edit is not copied, so its author can't change what was reviewed");
assert.equal(issueChange("issues", labeled(1, { state: "closed" })), null, "labelling a closed issue does nothing");
assert.equal(issueChange("issues", labeled(1, { label: "Factory" }))?.kind, "import", "labels match in any case");
assert.equal(issueChange("issues", delivery("unlabeled", 1, { label: "bug" })), null);

// Import
{
  assert.deepEqual(await post(labeled(1), "same"), { duplicate: false, intent: null, task: "imported" });
  assert.equal((await post(labeled(1), "same")).duplicate, true, "a redelivery does nothing");
  assert.equal((await post(delivery("opened", 1))).task, undefined, "opened and labeled for one issue make one task");
  assert.equal((await db.select().from(tasks)).length, 1);
  const task = (await byIssue(1))!;
  assert.deepEqual([task.status, task.title, task.description, task.assignee, task.created_by], ["backlog", "Issue 1", "Please fix it", null, "github:reporter"]);
  assert.deepEqual(task.overrides, { harness: [], runsOn: [], repository: [REPO] });
  assert.equal(taskRepo(task, await readRegistry(db)), REPO);
  assert.equal((await db.select().from(intents)).length, 0, "nothing runs until a person presses Start");
  assert.deepEqual(await SOURCES.board.ready(), []);

  await post(labeled(2, { repo: "o/off" }));
  await post(labeled(2, { repo: "o/unknown" }));
  assert.equal((await db.select().from(tasks)).length, 1, "a disabled or unregistered repo takes no issues");
  await post(labeled(2, { repo: "O/My_App" }));
  assert.deepEqual((await byIssue(2, "O/My_App"))?.overrides.repository, [REPO], "the repo matches in any case and is stored as registered");
}

// A long issue still fits the task form
{
  await post(labeled(3, { title: "t".repeat(256), body: "b".repeat(60_000) }));
  await post(labeled(4, { body: null }));
  for (const n of [3, 4]) {
    const task = (await byIssue(n))!;
    const parsed = newJobSchema.safeParse({ requestId: task.id, title: task.title, description: task.description, repo: REPO });
    assert.ok(parsed.success, `issue ${n} can be edited on the Board`);
  }
  assert.match((await byIssue(3))!.description, /The rest is in the GitHub issue/);
}

// Withdraw and restore
{
  const user = async () => ({ email: OWNER, emailVerified: true });
  const deps = { db, user, newJob: { harnesses: async () => null, registry: () => readRegistry(db) } } as never;
  assert.equal((await post(delivery("unlabeled", 1, { label: "factory", labels: [] }))).task, "withdrawn");
  assert.equal((await byIssue(1))!.status, "canceled");
  assert.equal((await post(labeled(1, { body: "Now clearer" }))).task, "restored");
  assert.deepEqual([(await byIssue(1))!.status, (await byIssue(1))!.description], ["backlog", "Now clearer"], "labelling again copies the text anew");
  assert.equal((await post(delivery("closed", 1, { state: "closed" }))).task, "withdrawn");
  assert.equal((await post(delivery("reopened", 1))).task, "restored");

  // Start, then the claim
  const task = (await byIssue(1))!;
  assert.equal((await startTask(deps, task.id)).ok, false, "an issue without a kind waits for a person to pick one");
  assert.ok((await editTask(deps, task.id, { title: "Better title", description: task.description, repo: REPO, kind: "bug", doneWhen: "It works" })).ok);
  assert.equal((await byIssue(1))!.issue_url, urlOf(1), "an edit keeps the link to the issue");
  assert.ok((await startTask(deps, task.id)).ok);
  assert.equal((await post(delivery("unlabeled", 1, { label: "factory", labels: [] }))).task, undefined, "a started task is stopped on the Board only");
  const claimed = await ops.claim({ sources: [SOURCES.board] as never, repos: async () => ["o/default"] });
  assert.equal(claimed.claimed.length, 1);
  const [job] = await db.select().from(jobs).where(eq(jobs.external_id, task.id));
  assert.equal(job!.repo, REPO, "it runs in the issue's repo, not the default one");
  assert.match(job!.description!, /Fixes o\/my_app#1/, "the agent is told how its pull request closes the issue");
  await db.update(tasks).set({ status: "in_progress" }).where(eq(tasks.id, task.id));
  assert.equal((await post(delivery("closed", 1, { state: "closed" }))).task, undefined);
  assert.equal((await post(labeled(1))).task, undefined);
  assert.equal((await byIssue(1))!.status, "in_progress", "a running task is left alone");

  const canceled = (await byIssue(4))!;
  assert.ok((await cancelTask(deps, canceled.id)).ok);
}

assert.deepEqual(issueRef(urlOf(12)), { repo: REPO, number: 12, text: "o/my_app#12" });
assert.equal(issueRef("https://github.com/o/a/pull/12"), undefined);
assert.equal(taskBrief({ description: "As written", done_when: null, issue_url: null }), "As written");

// The runner's read of GitHub
const listed = new Map<string, object[]>([
  [REPO, [
    { html_url: urlOf(4), title: "Issue 4", body: "x", user: { login: "a" } },
    { html_url: urlOf(5), title: "Missed", body: null, user: null },
    { html_url: `https://github.com/${REPO}/pull/6`, title: "A pull request", body: "", user: { login: "a" }, pull_request: {} },
  ]],
]);
const created: string[] = [];
const server = await serve(0, async (request) => {
  const url = new URL(request.url);
  const repo = /^\/repos\/([^/]+\/[^/]+)\//.exec(url.pathname)![1]!;
  if (repo === "o/default") return Response.json({ message: "Not Found" }, { status: 404 });
  if (url.pathname.endsWith("/labels/factory")) return Response.json({}, { status: created.includes(repo) ? 200 : 404 });
  if (url.pathname.endsWith("/labels")) {
    created.push(repo);
    return Response.json({}, { status: 201 });
  }
  assert.deepEqual([url.searchParams.get("state"), url.searchParams.get("labels")], ["open", "factory"]);
  return Response.json(listed.get(repo) ?? []);
});
try {
  const options = { api: `http://localhost:${server.port}`, tokens: { get: async () => "t" } };
  const github = { ensureFactoryLabel: (repo: never) => ensureFactoryLabel(repo, options), labeledIssues: (repo: never) => labeledIssues(repo, options) };
  // A repo whose name differs only where `_` would match any character
  await db.insert(repoSettings).values(repoRow("o/myxapp", { enabled: false }));
  await db.insert(tasks).values({ id: "other", title: "Other repo", description: "", status: "backlog", overrides: { harness: [], runsOn: [], repository: [] }, issue_url: urlOf(9, "o/myxapp"), created_by: "x" });
  await db.insert(tasks).values({ id: "board", title: "Written here", description: "", status: "backlog", overrides: { harness: [], runsOn: [], repository: [] }, created_by: "x" });

  const first = await syncIssues(github as never);
  assert.deepEqual(first.changed, { [REPO]: { imported: 1, withdrawn: 2 } }, "the missed issue is imported, and 2 and 3, no longer listed, are withdrawn");
  assert.deepEqual(first.labelsCreated, [REPO]);
  assert.equal(first.errors?.length, 1, "a repo the App can't read is reported and holds back no other");
  assert.equal((await byIssue(5))!.status, "backlog");
  assert.equal((await byIssue(4))!.status, "canceled", "a task a person canceled stays canceled while its issue is labelled");
  assert.equal(await byIssue(6), undefined, "a pull request is not an issue");
  for (const id of ["other", "board"]) assert.equal((await db.select().from(tasks).where(eq(tasks.id, id)))[0]!.status, "backlog", `${id} is left alone`);
  assert.deepEqual((await syncIssues(github as never)).changed, {}, "a second read changes nothing");
} finally {
  await server.close();
}

// A done task's issue, reopened, is filed as a new round. After the runner's read, whose counts a
// round left in the backlog would change.
{
  const user = async () => ({ email: OWNER, emailVerified: true });
  const deps = { db, user, newJob: { harnesses: async () => null, registry: () => readRegistry(db) } } as never;
  const rounds = () => db.select().from(tasks).where(eq(tasks.issue_url, urlOf(20))).orderBy(tasks.issue_round);
  const finish = (id: string) => db.update(tasks).set({ status: "done", updated_at: new Date() }).where(eq(tasks.id, id));
  const PR = `https://github.com/${REPO}/pull/21`;

  assert.equal((await post(labeled(20))).task, "imported");
  const first = (await byIssue(20))!;
  await db.update(tasks).set({ kind: "feature", done_when: "It works" }).where(eq(tasks.id, first.id));
  await finish(first.id);
  await db.insert(jobs).values({ ...linearJob("x", first.key, { repo: REPO, stage: "merged", pr_url: PR }), id: jobId("board", first.id), source: "board", external_id: first.id, writeback: { kind: "board", taskId: first.id } as never, source_state: { announced: true, overrides: first.overrides } as never });
  await db.insert(taskComments).values({ id: `${first.id}:note`, task_id: first.id, author: OWNER, body: "Shipped" });

  assert.equal((await post(delivery("opened", 20))).task, undefined, "an issue is opened once, so this one is late");
  assert.equal((await post(delivery("reopened", 20, { updatedAt: "2020-01-01T00:00:00Z" }))).task, undefined, "a delivery from before the task was done, sent again by hand");
  const listedDone = { repo: REPO, url: urlOf(20), title: "Issue 20", body: "", author: "reporter", labels: ["factory"] };
  assert.equal(await applyIssueChange(db, { kind: "import", issue: listedDone, relabeled: false }), null);
  assert.deepEqual(await reconcileIssues(db, REPO, [listedDone], { complete: false, readAt: new Date() }), { imported: 0, withdrawn: 0 }, "a task marked done by hand leaves its issue open and listed");
  assert.equal((await rounds()).length, 1);

  const later = new Date(Date.now() + 60_000).toISOString();
  assert.equal((await post(delivery("reopened", 20, { updatedAt: later }), "round-2")).task, "reopened");
  const second = (await byIssue(20))!;
  assert.notEqual(second.id, first.id);
  assert.deepEqual([second.status, second.issue_round, second.kind, second.done_when, second.assignee, second.created_by], ["backlog", 2, "feature", "It works", null, "github:reporter"]);
  const [settings] = await db.select().from(repoSettings).where(eq(repoSettings.repo, REPO));
  assert.ok(second.key.startsWith(`${settings!.task_prefix}-`) && second.key !== first.key, `a new round is numbered for its repository, not ${second.key}`);
  const [note] = await db.select().from(taskComments).where(eq(taskComments.task_id, second.id));
  assert.equal(note!.id, `${second.id}:reopened`);
  assert.ok(note!.body.includes(`/tasks/${first.key}`) && note!.body.includes(PR), "the new task points at the earlier round and its pull request");

  assert.equal((await post(delivery("reopened", 20), "round-2")).duplicate, true);
  assert.equal((await post(delivery("reopened", 20))).task, undefined);
  assert.equal((await post(labeled(20))).task, undefined);
  assert.equal((await post(delivery("closed", 20, { state: "closed" }))).task, "withdrawn");
  assert.equal((await post(delivery("reopened", 20))).task, "restored");
  assert.equal((await rounds()).length, 2);
  assert.ok((await startTask(deps, second.id)).ok);
  assert.equal((await SOURCES.board.ready()).find((d) => d.externalId === second.id)?.sourceState.issue_url, urlOf(20), "the job learns its issue, whose images the runner downloads");
  assert.equal((await post(delivery("reopened", 20))).task, undefined);
  assert.equal((await post(labeled(20))).task, undefined);
  assert.equal((await rounds()).length, 2);

  // The earlier round is as it was
  assert.equal((await rounds())[0]!.status, "done");
  assert.deepEqual((await db.select().from(taskComments).where(eq(taskComments.task_id, first.id))).map((c) => c.body), ["Shipped"]);
  assert.equal((await db.select().from(jobs).where(eq(jobs.id, jobId("board", first.id))))[0]!.pr_url, PR);

  // Done again, and reopened twice at once
  await finish(second.id);
  const both = await Promise.all([post(delivery("reopened", 20)), post(delivery("reopened", 20))]);
  assert.deepEqual(both.map((r) => r.task).filter(Boolean), ["reopened"]);
  assert.deepEqual((await rounds()).map((t) => [t.issue_round, t.status]), [[1, "done"], [2, "done"], [3, "backlog"]]);
}
console.log("issue intake regressions passed");
process.exit(0);
