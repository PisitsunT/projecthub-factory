import "./test-guard";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JobHost } from "../lib/host";

// The base branch a repo names: how it is checked and saved, what a push to it means, and what a
// launch, a sandbox clone and the closing of a merged task's issue do with it.

const secret = "s3cret";
const OWNER = "owner@example.com";
process.env.GITHUB_APP_WEBHOOK_SECRET = secret;
process.env.FACTORY_OWNER_EMAILS = OWNER;

const { eq, like } = await import("drizzle-orm");
const { default: ingestFunction } = await import("../functions/ingest/index");
const { db } = await import("../db/client");
const { intents, jobs, repoSettings, tasks, webhookDeliveries } = await import("../db/schema");
const { baseBranch, baseBranchSchema, withBaseBranch, wrongBase } = await import("../lib/base-branch");
const { TEST_MACHINE_ID } = await import("../lib/config");
const { exec } = await import("../lib/exec");
const { branchExists, fileOnBranch } = await import("../lib/github/installation");
const { closeIssue } = await import("../lib/github/issues");
const { localHost } = await import("../lib/host");
const repos = await import("../lib/repositories");
const { jobId, parseJob, SOURCES } = await import("../lib/sources");
const { boardRuntime } = await import("../lib/sources/board");
const { fetchBases, startThread } = await import("../runner/launch");
const { claimLaunch, releaseLaunch } = await import("../runner/ops");
const { cloneRepo } = await import("../runner/sandbox");
const { linearJob } = await import("./fixtures");
const { serve } = await import("./serve");

const stamp = Date.now();

// What a base branch may be called
const parsed = (name: string) => {
  const result = baseBranchSchema.safeParse(name);
  return result.success ? result.data : "refused";
};
assert.deepEqual(["", "  ", " develop ", "release/1.2", "team_x-1"].map(parsed), [null, null, "develop", "release/1.2", "team_x-1"]);
for (const bad of ["-x", "a b", "a..b", "a//b", "a/", "a.", "a/.b", "a.lock", "a.lock/b", "$(id)", "a;b", "a:b", "origin/develop", "refs/heads/develop", "factory/FAC-1", "x".repeat(201)]) {
  assert.equal(parsed(bad), "refused", `${bad.slice(0, 20)} is refused`);
}
assert.equal(baseBranch(undefined), "main");
assert.equal(baseBranch({ base_branch: null }), "main");
assert.equal(wrongBase(null, "main"), null, "a job from before the base was recorded is held to nothing");
assert.equal(wrongBase("develop", "develop"), null);
assert.match(wrongBase("develop", "main")!, /targets main, but this job's base branch is develop/);
assert.equal(withBaseBranch("m", null), "m", "a repo that names no base gets the message as it was");
assert.match(withBaseBranch("m", "develop"), /^m\n\n## Base branch\n[^]+gh pr create --base develop/);

// Saving it: GitHub is asked only when it changes
const REPO = `base-${stamp}/onboarded`;
const PLAIN = `base-${stamp}/plain`;
await db.insert(repoSettings).values([
  { repo: REPO, onboarding_state: "ready", updated_at: new Date(), updated_by: OWNER },
  { repo: PLAIN, updated_at: new Date(), updated_by: OWNER },
]);
const askedFor: string[] = [];
let github: (branch: string) => boolean = (branch) => branch === "develop";
const deps = {
  user: async () => ({ email: OWNER, emailVerified: true }),
  registry: () => repos.readRegistry(db),
  harnesses: async () => null,
  branchExists: async (repo: string, branch: string) => (askedFor.push(`${repo}#${branch}`), github(branch)),
  save: (choice: Parameters<typeof repos.writeRepository>[1], by: string) => repos.writeRepository(db, choice, by, new Date()),
};
const save = (repo: string, base: string) =>
  repos.saveRepository(deps, { repo, displayName: repo.split("/")[1], enabled: true, provider: null, execution: null, autonomy: "off", requireBugbot: true, baseBranch: base });
const stored = async (repo: string) => (await db.select().from(repoSettings).where(eq(repoSettings.repo, repo)))[0]!.base_branch;
const pushes = async (repo: string) => (await db.select().from(intents).where(like(intents.id, `panel:repo_push:${repo}:%`))).map((i) => JSON.parse(i.detail!) as unknown);

assert.deepEqual(await save(REPO, "nope"), { ok: false, status: 400, message: `${REPO} has no branch nope on GitHub. Push it first.` });
github = () => {
  throw new Error("GitHub is down");
};
assert.deepEqual(await save(REPO, "develop"), { ok: false, status: 502, message: "Could not check the base branch on GitHub: GitHub is down" });
assert.equal(await stored(REPO), null, "neither is saved");
github = (branch) => branch === "develop";
assert.deepEqual(await save(REPO, "main"), { ok: false, status: 400, message: `${REPO} has no branch main on GitHub. Push it first.` });
assert.deepEqual(await save(REPO, "develop"), { ok: true });
assert.equal(await stored(REPO), "develop");
assert.deepEqual(await pushes(REPO), [{ repo: REPO, files: [], truncated: true }], "an onboarded repo's new base counts as a push that changed everything");
const asks = askedFor.length;
assert.deepEqual(await save(REPO, "develop"), { ok: true });
assert.equal(askedFor.length, asks, "an unchanged base asks GitHub nothing");
assert.equal((await pushes(REPO)).length, 1, "nor rebuilds anything");
assert.deepEqual(await save(PLAIN, "develop"), { ok: true });
assert.deepEqual(await pushes(PLAIN), [], "a repo that was never onboarded has nothing to rebuild");
assert.deepEqual(await save(PLAIN, ""), { ok: true });
assert.equal(await stored(PLAIN), null, "an empty field names none");

// A push counts when it goes to the base branch the repo names, else to GitHub's default branch
let sent = 0;
const push = async (repo: string, branch: string) => {
  const raw = JSON.stringify({ ref: `refs/heads/${branch}`, after: `sha-${stamp}-${++sent}`, repository: { full_name: repo, default_branch: "main" }, commits: [{ modified: ["bun.lock"] }] });
  const response = await ingestFunction.fetch(
    new Request("http://function/webhooks/github", {
      method: "POST",
      headers: { "x-github-event": "push", "x-github-delivery": `base-regress-${stamp}-${sent}`, "x-hub-signature-256": `sha256=${createHmac("sha256", secret).update(raw).digest("hex")}` },
      body: raw,
    }),
  );
  assert.equal(response.status, 200);
  return ((await response.json()) as { intent: string | null }).intent;
};
assert.equal(await push(REPO, "develop"), "recheck_conflicts,repo_push");
assert.equal(await push(REPO.toUpperCase(), "develop"), "recheck_conflicts,repo_push", "names match in any case");
assert.equal(await push(REPO, "main"), null, "the default branch means nothing once another is named");
assert.equal(await push(PLAIN, "main"), "recheck_conflicts,repo_push");
assert.equal(await push(PLAIN, "develop"), null);
assert.equal(await push(`base-${stamp}/unknown`, "main"), "recheck_conflicts,repo_push", "an unregistered repo keeps its default branch");

// A launch records the base it told the thread, and a released one forgets it
const key = `base-regress-${stamp}`;
await db.insert(jobs).values(linearJob(key, key, { repo: REPO }));
const slot = { id: TEST_MACHINE_ID, repos: [REPO], maxInFlight: 1000 };
const told = async () => (await db.select().from(jobs).where(eq(jobs.key, key)))[0]!.base_branch;
try {
  assert.equal(await claimLaunch(key, "pending:1", slot, undefined, { execution: "local", ticket: null, base: "develop" }), true);
  assert.equal(await told(), "develop");
  await releaseLaunch(key, "pending:1");
  assert.equal(await told(), null);
} finally {
  // The scripts after this one share the database, and would launch a queued job left in it.
  await db.delete(jobs).where(eq(jobs.key, key));
}

const calls: string[][] = [];
const fake: JobHost = {
  t3: "/sandbox/t3",
  run: async (_command, args) => (calls.push(args), { stdout: '{"threadId":"mcp:fake"}', stderr: "" }),
  readFile: async () => null,
  writeFile: async () => {},
  exists: async () => true,
  list: async () => [],
  mtimeMs: async () => 0,
  remove: async () => {},
};
await startThread(fake, "/repo", "factory/X", "X", "m", { provider: "codex", model: "gpt-5.5" }, "develop");
assert.equal(calls[0]![calls[0]!.indexOf("--worktree") + 1], "origin/develop", "the worktree is cut from the base branch");
calls.length = 0;
await cloneRepo(fake, "o/r", "develop");
await cloneRepo(fake, "o/r", null);
assert.deepEqual(calls.map((args) => args.slice(0, -2)), [["clone", "--quiet", "--branch", "develop"], ["clone", "--quiet"]], "a clone checks out the named base, or else GitHub's default branch");

// Real repos: each base is read after a fetch, and one that can't be read holds back no other
const dir = mkdtempSync(join(tmpdir(), "base-branch-"));
const git = async (cwd: string, ...args: string[]) => (await exec("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd })).stdout.trim();
try {
  const origin = join(dir, "origin");
  const checkout = join(dir, "checkout");
  await git(dir, "init", "--quiet", "--initial-branch=main", origin);
  await git(origin, "commit", "--quiet", "--allow-empty", "-m", "one");
  await git(dir, "clone", "--quiet", origin, checkout);
  await git(origin, "checkout", "--quiet", "-b", "develop");
  await git(origin, "commit", "--quiet", "--allow-empty", "-m", "two");
  const entry = (repo: string, base?: string) => ({ key: repo, sandbox_id: null, attempt: 1, source: "linear" as const, source_state: { state: null, labels: [], labelGroups: [], factoryCommentIds: [] }, repo, branch: "b", threadTitle: "t", message: "m", harness: { provider: "codex", model: "m" }, ticket: null, base });
  const { origins, failed } = await fetchBases(
    [entry("o/gone", "develop"), entry("o/missing", "nope"), entry("o/dev", "develop"), entry("o/main")],
    new Map([["o/gone", join(dir, "nowhere")], ["o/missing", checkout], ["o/dev", checkout], ["o/main", checkout]]),
    localHost,
  );
  assert.deepEqual([...origins], [["o/dev", await git(origin, "rev-parse", "develop")], ["o/main", await git(origin, "rev-parse", "main")]]);
  assert.deepEqual([...failed.keys()], ["o/gone", "o/missing"]);
  assert.match(failed.get("o/missing")!, /^could not read origin\/nope of o\/missing: /);
} finally {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
}

// What is asked of GitHub
const seen: { method: string; path: string; body: unknown }[] = [];
let answer: { status: number; body: object } = { status: 200, body: {} };
const server = await serve(0, async (request) => {
  const url = new URL(request.url);
  seen.push({ method: request.method, path: url.pathname + url.search, body: request.method === "GET" ? null : await request.json() });
  return Response.json(answer.body, { status: answer.status });
});
try {
  const options = { api: `http://localhost:${server.port}`, tokens: { get: async () => "t" } };
  assert.equal(await branchExists("o/r", "release/1", options), true);
  answer = { status: 404, body: { message: "Not Found" } };
  assert.equal(await branchExists("o/r", "nope", options), false);
  assert.equal(await fileOnBranch("o/r", "a.json", "release/1", options), null);
  answer = { status: 200, body: { content: Buffer.from("text").toString("base64"), encoding: "base64" } };
  assert.equal(await fileOnBranch("o/r", "a.json", null, options), "text");
  assert.deepEqual(seen.map((s) => s.path), ["/repos/o/r/git/ref/heads/release/1", "/repos/o/r/git/ref/heads/nope", "/repos/o/r/contents/a.json?ref=release%2F1", "/repos/o/r/contents/a.json"]);
  answer = { status: 500, body: {} };
  await assert.rejects(branchExists("o/r", "develop", options), /answered 500/, "an outage is not a missing branch");

  seen.length = 0;
  answer = { status: 200, body: {} };
  assert.equal(await closeIssue("o/r", 7, options), "closed");
  assert.deepEqual(seen, [{ method: "PATCH", path: "/repos/o/r/issues/7", body: { state: "closed", state_reason: "completed" } }]);
  for (const status of [403, 404, 410, 422]) {
    answer = { status, body: { message: "no" } };
    assert.equal(await closeIssue("o/r", 7, options), "refused", `${status} is not worth asking again`);
  }
  for (const [status, message] of [[500, "down"], [403, "API rate limit exceeded"]] as const) {
    answer = { status, body: { message } };
    await assert.rejects(closeIssue("o/r", 7, options), /answered/, `${message} is tried again`);
  }
} finally {
  await server.close();
}

// A merge closes the issue its task came from, last, so an outage loses nothing on the Board
const overrides = { harness: [], runsOn: [], repository: [] };
await db.insert(tasks).values([
  { id: `${key}-issue`, title: "t", description: "", status: "in_progress", overrides, issue_url: `https://github.com/${REPO}/issues/12`, created_by: "x" },
  { id: `${key}-own`, title: "t", description: "", status: "in_progress", overrides, created_by: "x" },
]);
const taskIds = [`${key}-issue`, `${key}-own`];
await db.insert(jobs).values(
  taskIds.map((id) => ({
    ...linearJob(id, id, { repo: REPO, machine_id: TEST_MACHINE_ID, pr_url: `https://github.com/${REPO}/pull/1`, stage_summary: "s" }),
    id: jobId("board", id),
    source: "board" as const,
    writeback: { kind: "board", taskId: id } as never,
    source_state: { announced: true, overrides } as never,
  })),
);
const status = async (id: string) => (await db.select().from(tasks).where(eq(tasks.id, id)))[0]!.status;
const writeBack = async (id: string, stage: "merged" | "failed") =>
  SOURCES.board.writeBack(parseJob((await db.select().from(jobs).where(eq(jobs.id, jobId("board", id))))[0]!) as never, { stage, eventId: `${id}-${stage}` } as never);
const closed: string[] = [];
let down = true;
boardRuntime.closeIssue = async (repo, number) => {
  if (down) throw new Error("GitHub is down");
  closed.push(`${repo}#${number}`);
  return "closed";
};
await writeBack(`${key}-issue`, "failed");
await assert.rejects(writeBack(`${key}-issue`, "merged"), /GitHub is down/, "so the write-back is tried again");
assert.equal(await status(`${key}-issue`), "done", "the task is done whatever GitHub says");
down = false;
await writeBack(`${key}-issue`, "merged");
await writeBack(`${key}-own`, "merged");
assert.deepEqual(closed, [`${REPO}#12`], "only a merge closes one, and only a task that has one");
assert.equal(await status(`${key}-own`), "done");

await db.delete(jobs).where(like(jobs.external_id, `${key}-%`));
await db.delete(tasks).where(like(tasks.id, `${key}-%`));
await db.delete(intents).where(like(intents.id, `%${stamp}%`));
await db.delete(webhookDeliveries).where(like(webhookDeliveries.delivery_id, `github:base-regress-${stamp}-%`));
await db.delete(repoSettings).where(like(repoSettings.repo, `base-${stamp}/%`));
console.log("base branch regressions passed");
process.exit(0);
