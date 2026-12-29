import "./test-guard";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { asc, eq, like, or } from "drizzle-orm";
import type { SessionUser } from "../lib/auth/owner";
import type { MachineDeps } from "../lib/machine-owner";
import type { InputOf, OpName, OutputOf } from "../lib/runner-api/ops";

// What a machine's key opens and what it doesn't, over HTTP as a runner uses it: two people's machines
// in two projects, where neither reads or changes the other's work, one is revoked without the other
// noticing, and a runner that has a key and no database password does a whole pass.

const BOSS = "admin@example.com";
process.env.FACTORY_ADMIN_EMAILS = BOSS;
process.env.FACTORY_INGEST_SECRET = "shared-secret-of-older-machines";

const { db } = await import("../db/client");
const { auditLog, events, intentReceipts, intents, jobEvidence, jobs, jobScreenshots, machineKeys, machineRequests, machines, members, projectMembers, projects, repoSettings, runs, slackMessages, taskComments, tasks } = await import("../db/schema");
const { default: ingestFunction } = await import("../functions/ingest/index");
const { minting } = await import("../lib/github/app");
const { connectCode, hashesOf, hashOf, isMachineKey, MACHINE_HEADER, newMachineKey, reportToken } = await import("../lib/machine-key");
const { issueKey, keyedMachines, revokeKey } = await import("../lib/machine-keys");
const { askToConnect, connectMachine, REQUEST_TTL_MS, waitingMachine } = await import("../lib/machine-requests");
const { settleMachines, shareWithProject } = await import("../lib/machine-owner");
const { isUninstalled, ONLINE_WINDOW_MS, UNINSTALL_WINDOW_MS } = await import("../lib/machine");
const { askUninstall } = await import("../lib/machine-uninstall");
const { withAccess } = await import("../lib/members");
const { decode, encode } = await import("../lib/runner-api/codec");
const { handleRunner } = await import("../lib/runner-api/handler");
const { RUNNER_OPS } = await import("../lib/runner-api/ops");
const { jobId } = await import("../lib/sources");
const { requestedStop } = await import("../lib/stop");
const { TEST_BRANCH_ENV, TEST_ENDPOINT_ENV } = await import("../lib/test-mode");
const { NO_OVERRIDES } = await import("../lib/ticket-overrides");
const { linearJob } = await import("./fixtures");
const { serve } = await import("./serve");

const stamp = Date.now() % 1_000_000;
const [ANN, BEN] = ["key-ann@example.com", "key-ben@example.com"];
const [P, Q] = ["key-project-a", "key-project-b"];
const [REPO_A, REPO_B] = ["key-owner/app-a", "key-owner/app-b"];
const M = { ann: `key-ann-${stamp}`, ben: `key-ben-${stamp}` };
const made: string[] = [];

const clean = async () => {
  await db.delete(projects).where(like(projects.id, "key-project-%"));
  await db.delete(members).where(like(members.email, "key-%"));
  await db.delete(repoSettings).where(like(repoSettings.repo, "key-owner/%"));
  await db.delete(machines).where(like(machines.id, "key-%"));
  await db.delete(machineRequests).where(like(machineRequests.machine_id, "key-%"));
  await db.delete(intents).where(like(intents.id, "key-%"));
  await db.delete(slackMessages).where(like(slackMessages.id, "key-%"));
  await db.delete(runs).where(like(runs.session_id, "key-%"));
  await db.delete(events).where(like(events.event_id, "key-%"));
  await db.delete(jobEvidence).where(like(jobEvidence.job_key, "KEY-%"));
  await db.delete(jobs).where(like(jobs.external_id, "key-%"));
  for (const id of made) {
    await db.delete(taskComments).where(eq(taskComments.task_id, id));
    await db.delete(jobs).where(eq(jobs.external_id, id));
    await db.delete(tasks).where(eq(tasks.id, id));
  }
};
await clean();

const onGitHub = new Set<string>();
const mintedFor: string[] = [];
minting.app = async (repo) => {
  mintedFor.push(repo);
  return { token: `ghs_${repo}`, expiresAt: Date.now() + 3_600_000 };
};
const home = mkdtempSync(join(tmpdir(), "factory-key-"));
const server = await serve(0, async (request) => {
  const path = new URL(request.url).pathname;
  const name = /^\/api\/runner\/([^/]+)$/.exec(path)?.[1];
  // GitHub, for the runner that is started below.
  if (path.startsWith("/github/")) {
    onGitHub.add(`${path} ${request.headers.get("authorization")}`);
    return Response.json({ message: "Not Found" }, { status: 404 });
  }
  if (name === "connect") {
    const asked = await askToConnect(db, await request.json());
    return Response.json(asked, { status: asked.ok ? 200 : asked.status });
  }
  if (name) return handleRunner(db, request, name);
  return path === "/ingest" ? ingestFunction.fetch(request) : new Response("not found", { status: 404 });
});
const panel = `http://localhost:${server.port}`;

type Answer<N extends OpName> = { status: number; body: OutputOf<N> & { error?: string; code?: string } };
const asked = new Set<string>();
async function call<N extends OpName>(as: { key: string; id: string }, name: N, input?: InputOf<N>): Promise<Answer<N>> {
  asked.add(name);
  const res = await fetch(`${panel}/api/runner/${name}`, {
    method: "POST",
    headers: { authorization: `Bearer ${as.key}`, [MACHINE_HEADER]: as.id },
    body: input === undefined ? "" : encode(input),
  });
  return { status: res.status, body: decode(await res.text()) as Answer<N>["body"] };
}
const ok = async <N extends OpName>(as: { key: string; id: string }, name: N, input?: InputOf<N>) => {
  const { status, body } = await call(as, name, input);
  assert.equal(status, 200, `${name}: ${JSON.stringify(body)}`);
  return body as OutputOf<N>;
};
const jobRow = async (key: string) => (await db.select().from(jobs).where(eq(jobs.key, key)))[0]!;

try {
  await db.insert(projects).values([P, Q].map((id) => ({ id, name: id, updated_by: BOSS })));
  await db.insert(projectMembers).values([
    { project_id: P, email: ANN, role: "member", can_merge: true, updated_by: BOSS },
    { project_id: Q, email: BEN, role: "owner", updated_by: BOSS },
  ]);
  await db.insert(repoSettings).values([
    { repo: REPO_A, project_id: P, updated_at: new Date(), updated_by: BOSS },
    { repo: REPO_B, project_id: Q, updated_at: new Date(), updated_by: BOSS },
  ]);
  const [ann, ben, boss] = (await Promise.all([ANN, BEN, BOSS].map((email) => withAccess(db, { email, emailVerified: true })))) as [SessionUser, SessionUser, SessionUser];
  const by = (user: SessionUser) => ({ db, user: async () => user });

  // --- who gets a key
  const ask = async (machine: string, key = newMachineKey(), more: Record<string, unknown> = {}) => {
    const asked = await askToConnect(db, { machine, name: `${machine}'s name`, system: "Linux", ...hashesOf(key), ...more });
    return { key, asked, code: connectCode(hashOf(key)) };
  };
  /** A machine makes its key and asks; the person lets it in. */
  const addMachine = async (deps: MachineDeps, machine: string, shared: boolean) => {
    const { key, asked, code } = await ask(machine);
    assert.deepEqual(asked, { ok: true, code }, "the panel and the machine work out the same code");
    return { ...(await connectMachine(deps, code, shared)), key };
  };
  const early = await ask(M.ann);
  assert.match(early.code, /^[B-Z]{4}-[B-Z]{4}$/);
  assert.equal((await call({ key: early.key, id: M.ann }, "machine.hello")).status, 401, "a key opens nothing before someone lets the machine in");
  assert.deepEqual(await db.select().from(machines).where(eq(machines.id, M.ann)), [], "and asking makes no machine");
  assert.ok(!JSON.stringify(await db.select().from(machineRequests)).includes("pfm_"));
  assert.deepEqual(await waitingMachine(by(ann), early.code.toLowerCase().replace("-", " ")), { code: early.code, id: M.ann, name: `${M.ann}'s name`, system: "Linux", already: false, keyed: false }, "a code is found however it is typed");
  assert.equal(await waitingMachine({ db, user: async () => null }, early.code), null, "nobody sees it without signing in");
  assert.equal((await connectMachine({ db, user: async () => null }, early.code, false)).ok, false, "nor lets it in");
  const LATER = Date.now() + REQUEST_TTL_MS + 1000;
  assert.equal((await connectMachine(by(ann), early.code, false, LATER)).ok, false, "a code ends after ten minutes");
  assert.equal(await waitingMachine(by(ann), early.code, LATER), null);
  assert.equal((await askToConnect(db, { machine: M.ben, name: "x", system: "Linux", ...hashesOf(newMachineKey()) }, LATER)).ok, true);
  assert.equal(await waitingMachine(by(ann), early.code), null, "and the next request sweeps it away");
  await db.delete(machineRequests).where(like(machineRequests.machine_id, "key-%"));
  for (const more of [{ name: "" }, { name: "a\nb" }, { name: "a\u202Eb" }, { name: "x".repeat(101) }, { system: "Plan 9" }, { key_hash: "x" }, { machine: "a b c d" }, { person: BEN }]) {
    assert.equal((await ask(M.ann, newMachineKey(), more)).asked.ok, false, `refused: ${JSON.stringify(more)}`);
  }

  const annKey = await addMachine(by(ann), M.ann, false);
  const benKey = await addMachine(by(ben), M.ben, false);
  assert.ok(annKey.ok && benKey.ok && isMachineKey(annKey.key) && isMachineKey(benKey.key), "letting in a machine that never ran makes it theirs, and its key good");
  assert.equal((await connectMachine(by(ben), connectCode(hashOf(annKey.key)), false)).ok, false, "a code works once");
  const retake = await ask(M.ann);
  assert.deepEqual(await waitingMachine(by(ann), retake.code), { code: retake.code, id: M.ann, name: `${M.ann}'s name`, system: "Linux", already: true, keyed: true }, "the page says that a new key replaces the present one");
  assert.equal((await connectMachine(by(ben), retake.code, false)).ok, false, "someone else can't take a machine over by letting it in");
  assert.equal((await connectMachine(by(boss), retake.code, true)).ok, false, "not even an admin");
  assert.equal((await call({ key: annKey.key, id: M.ann }, "machine.hello")).status, 200, "and its key goes on working");
  await db.delete(machineRequests).where(eq(machineRequests.code, retake.code));
  assert.deepEqual((await db.select({ person: machines.person }).from(machines).where(eq(machines.id, M.ann)))[0], { person: ANN });
  const [stored] = await db.select().from(machineKeys).where(eq(machineKeys.machine_id, M.ann));
  assert.equal(stored!.key_hash, hashOf(annKey.key!), "only its hash is kept");
  assert.ok(!JSON.stringify(stored).includes(annKey.key!));
  for (const [user, what] of [[ann, "someone else"], [boss, "an admin"]] as const) {
    assert.equal((await issueKey(by(user), M.ben)).ok, false, `${what} gets no key for a machine that is a person's`);
    assert.equal((await revokeKey(by(user), M.ben)).ok, false, `nor revokes it: ${what}`);
  }
  assert.equal((await addMachine(by(ann), M.ben, false)).ok, false, "nor by adding it again");
  assert.equal((await addMachine(by(ann), `key-new-${stamp}`, true)).ok, false, "only an admin shares a machine with everyone");
  const everyones = `key-all-${stamp}`;
  await db.insert(machines).values({ id: everyones, name: "everyone's", last_seen_at: new Date(), heartbeat: {}, shared: true });
  try {
    const kept = await issueKey(by(boss), everyones);
    assert.ok(kept.ok, "an admin gives a shared machine its key");
    for (const outcome of [await addMachine(by(ann), everyones, false), await issueKey(by(ann), everyones), await revokeKey(by(ann), everyones)]) assert.equal(outcome.ok, false, "nobody else does, though they see its ID");
    assert.equal((await db.select().from(machineKeys).where(eq(machineKeys.machine_id, everyones)))[0]!.key_hash, hashOf(kept.key!), "and its key goes on working");
  } finally {
    await db.delete(machines).where(eq(machines.id, everyones));
  }
  let A = { key: annKey.key!, id: M.ann };
  const B = { key: benKey.key!, id: M.ben };

  // --- the door
  assert.equal((await ok(A, "machine.hello")).machine, M.ann);
  assert.equal((await call({ key: "", id: M.ann }, "jobs.find", {})).status, 401, "no key");
  assert.equal((await call({ key: `${A.key.slice(0, -1)}${A.key.endsWith("A") ? "B" : "A"}`, id: M.ann }, "jobs.find", {})).status, 401, "a key nobody issued");
  assert.equal((await call({ key: reportToken(A.key), id: M.ann }, "jobs.find", {})).status, 401, "the token agents report with opens nothing here");
  assert.equal((await call({ key: A.key, id: M.ben }, "jobs.find", {})).status, 403, "a machine can't say it is another");
  assert.equal((await call(A, "sql.run" as OpName)).status, 404, "there is no operation but the named ones");
  assert.equal((await call(A, "toString" as OpName)).status, 404);

  // --- the work: each project has a job in progress, one that waits and a Board task
  const now = new Date();
  const board = async (repo: string, assignee: string) => {
    const id = randomUUID();
    made.push(id);
    await db.insert(tasks).values({ id, title: `Task of ${assignee}`, description: "Private", status: "ready", overrides: { ...NO_OVERRIDES, repository: [repo] }, created_by: assignee, assignee });
    return id;
  };
  const [taskA, taskB] = [await board(REPO_A, ANN), await board(REPO_B, BEN)];
  const stopped = requestedStop({ at: now, by: "owner", reason: "changed my mind", reopen: false });
  const working = { stage: "implementing", stage_at: now, t3_thread_id: "thread", stop: stopped, stop_event_id: "key-stop" } as const;
  await db.insert(jobs).values([
    linearJob("key-held-b", "KEY-1", { ...working, repo: REPO_B, machine_id: M.ben, session_id: "key-session-b", description: "Private", codex_slot: null }),
    linearJob("key-queued-b", "KEY-2", { repo: REPO_B }),
    linearJob("key-held-a", "KEY-3", { ...working, repo: REPO_A, machine_id: M.ann, session_id: "key-session-a" }),
    linearJob("key-queued-a", "KEY-4", { repo: REPO_A }),
    // In a project of both this would be Ann's to run; it is the other's by its pin.
    linearJob("key-pinned-b", "KEY-5", { repo: REPO_A, target_machine_id: M.ben }),
  ]);
  const at = new Date();
  await db.insert(runs).values([
    { session_id: "key-session-b", job_key: "KEY-1", repo: REPO_B, branch: "factory/KEY-1", started_at: at, last_event_at: at },
    { session_id: "key-session-a", job_key: "KEY-3", repo: REPO_A, branch: "factory/KEY-3", started_at: at, last_event_at: at },
  ]);
  const heldB = jobId("linear", "key-held-b");
  await db.insert(intents).values([
    { id: "key-stop-b", kind: "stop", job_id: heldB, created_at: at },
    { id: "key-merge-b", kind: "approve_merge", job_id: heldB, created_at: at },
    { id: "key-answer-b", kind: "answer", job_id: heldB, created_at: at },
    { id: "key-queued-b", kind: "retry_job", job_id: jobId("linear", "key-queued-b"), created_at: at },
    { id: "key-pinned-b", kind: "claim", job_id: jobId("linear", "key-pinned-b"), created_at: at },
    { id: "key-onboard-b", kind: "onboard_repo", detail: REPO_B, created_at: at },
    { id: "key-ci-b", kind: "main_ci_failed", detail: JSON.stringify({ repo: REPO_B, sha: "c1", branch: "main" }), created_at: at },
    { id: "key-stop-a", kind: "stop", job_id: jobId("linear", "key-held-a"), created_at: at },
  ]);
  await db.insert(slackMessages).values({ id: "key-slack-b", job_id: heldB, kind: "question" as never, state: "open", channel: "C", ts: "1", created_at: at, updated_at: at });
  await db.insert(jobEvidence).values({ job_key: "KEY-1", sha: "a".repeat(40), attempt: 1, repo: REPO_B, clean: true, producer: "agent", source: "none", checks: [], event_id: "key-evidence-b", recorded_at: at });

  /** Everything of Ben's that a key could reach. */
  const bens = async () => ({
    jobs: await db.select().from(jobs).where(or(eq(jobs.repo, REPO_B), eq(jobs.target_machine_id, M.ben))).orderBy(asc(jobs.key)),
    tasks: await db.select().from(tasks).where(eq(tasks.assignee, BEN)),
    comments: await db.select().from(taskComments).where(eq(taskComments.task_id, taskB)),
    intents: await db.select().from(intents).where(like(intents.id, "key-%-b")).orderBy(asc(intents.id)),
    receipts: await db.select().from(intentReceipts).where(like(intentReceipts.intent_id, "key-%-b")),
    slack: await db.select().from(slackMessages).where(like(slackMessages.id, "key-%")),
    repo: await db.select().from(repoSettings).where(eq(repoSettings.repo, REPO_B)),
    machine: await db.select().from(machines).where(eq(machines.id, M.ben)),
    runs: await db.select().from(runs).where(eq(runs.job_key, "KEY-1")),
    evidence: await db.select().from(jobEvidence).where(eq(jobEvidence.job_key, "KEY-1")),
    screenshots: await db.select().from(jobScreenshots).where(eq(jobScreenshots.job_key, "KEY-1")),
    audit: await db.select().from(auditLog).where(eq(auditLog.job_id, heldB)),
  });

  // --- Ann's machine asks for all of it, by id, by key and by listing
  const before = await bens();
  const others = [heldB, jobId("linear", "key-queued-b"), jobId("linear", "key-pinned-b")];
  assert.deepEqual((await ok(A, "jobs.find", {})).map((j) => j.key), ["KEY-3", "KEY-4"], "it lists its own work and what waits in its project");
  assert.deepEqual(await ok(A, "jobs.find", { ids: others, keys: ["KEY-1", "KEY-2", "KEY-5"] }), []);
  assert.deepEqual((await ok(A, "jobs.states")).jobs.map((j) => j.key), ["KEY-3", "KEY-4"], "of the rest it learns the keys, whose branches cleanup leaves alone");
  assert.deepEqual((await ok(A, "jobs.working")).map((w) => w.job.key), ["KEY-3"]);
  assert.deepEqual((await ok(A, "jobs.toLaunch")).map((j) => j.key), ["KEY-4"]);
  assert.deepEqual((await ok(A, "board.ready")).map((d) => d.externalId), [taskA], "Board tasks too");
  assert.deepEqual((await ok(A, "intents.open")).filter((o) => o.intent.id.startsWith("key-")).map((o) => o.intent.id), ["key-stop-a"]);
  assert.deepEqual((await ok(A, "runs.recent", {})).filter((r) => r.run.session_id.startsWith("key-")).map((r) => r.run.job_key), ["KEY-3"]);
  assert.deepEqual([await ok(A, "runs.agents", "key-session-b"), await ok(A, "runs.codex", "KEY-1"), await ok(A, "jobs.evidence", { key: "KEY-1", attempt: 1 })], [[], [], []]);
  assert.equal((await ok(A, "repos.read")).find((r) => r.repo === REPO_B)!.updated_by, "", "of a repository in another project it learns what routes a label, and no more");
  assert.deepEqual((await ok(A, "issues.repos")).filter((r) => r.startsWith("key-")), [REPO_A]);

  const reported = { attempt: 1, stage_summary: "x", question: null, pr_url: null, stage_event_id: "key-x", delivered_reply_ids: [] };
  const audit = { at, actor: "runner", action: "merge_succeeded" as const, target: "x", head_sha: "x", result: null, detail: "x" };
  for (const id of others) {
    const key = (await db.select({ key: jobs.key }).from(jobs).where(eq(jobs.id, id)))[0]!.key;
    assert.equal(await ok(A, "jobs.patch", { id, set: { stage: "merged" }, audit }), null, `patch ${key}`);
    assert.equal(await ok(A, "jobs.patch", { key, set: { machine_id: M.ann, t3_thread_id: null } }), null, `take ${key}`);
    assert.equal(await ok(A, "jobs.claimLaunch", { key, marker: "launching:x", repos: [REPO_A, REPO_B], maxInFlight: 9 }), false, `launch ${key}`);
    assert.equal(await ok(A, "jobs.leaseSlot", { key, slots: ["/slot"] }), null, `lease a login to ${key}`);
    assert.equal(await ok(A, "jobs.advanceStop", { id, from: stopped, next: { ...stopped, state: "confirmed" } }), false, `end the stop of ${key}`);
    assert.equal(await ok(A, "jobs.claimFeedback", { id, feedback: "f", stage: "implementing" }), false, `take the review of ${key}`);
    assert.equal(await ok(A, "jobs.claimFix", { id, head: "h", why: ["build"] }), null, `send ${key} back to get green`);
    await ok(A, "jobs.releaseFix", { id, head: "theirs" });
    assert.equal((await call(A, "jobs.claimReplies", { id, replyIds: ["r"], answer: "yes", at })).status, 409, `answer ${key}`);
    assert.equal((await call(A, "jobs.claimConflict", { id, head: "h" })).status, 409, `send ${key} back`);
    assert.equal((await call(A, "jobs.audit", { id, row: audit })).status, 409, `write in the log of ${key}`);
    assert.equal((await call(A, "board.tell", { id, reported, what: { kind: "reopen" } })).status, 409, `reopen ${key}`);
    assert.equal((await call(A, "board.writeBack", { id, reported, stage: "merged", eventId: "key-x" })).status, 409, `report on ${key}`);
    assert.equal((await call(A, "board.replies", { id, reported })).status, 409, `read the answers to ${key}`);
    assert.equal((await call(A, "linear.state", { id, state: "Done" })).status, 409, `move the issue of ${key}`);
  }
  assert.equal((await call(A, "jobs.patch", { key: "KEY-3", set: { machine_id: M.ben } })).status, 409, "it can't push work on another machine either");
  assert.notEqual((await call(A, "jobs.patch", { key: "KEY-3", set: { target_machine_id: M.ann } as never })).status, 200, "nor change whose a job is");
  assert.notEqual((await call(A, "jobs.patch", { key: "KEY-3", set: { person: BEN } as never })).status, 200);
  for (const id of before.intents.map((i) => i.id)) assert.equal(await ok(A, "intents.lease", id), false, `take ${id}`);
  await ok(A, "intents.finish", { id: "key-merge-b", attempts: 1, handled_at: at, retry_at: null, result: "x", keep: true });
  // The panel sends Slack's messages itself, so no key reads or writes one, a runner's from before that included.
  for (const gone of ["slack.jobs", "slack.messages", "slack.claim", "slack.save", "slack.drop", "slack.dropStale", "settings.notifications", "jobs.costs"]) {
    assert.equal((await call(A, gone as never, "key-slack-b" as never)).status, 404, gone);
    asked.delete(gone);
  }
  assert.equal(await ok(A, "repos.onboarding", { repo: REPO_B, from: { state: null, detail: null }, to: { state: "ready", detail: {} as never }, at }), false);
  assert.equal((await call(A, "repos.secretsSet", { repo: REPO_B, names: ["X"] })).status, 409);
  assert.equal((await call(A, "repos.secretsUnset", { repo: REPO_B, names: ["X"] })).status, 409);
  assert.equal((await call(A, "issues.reconcile", { repo: REPO_B, issues: [], complete: true, readAt: at })).status, 409);
  await db.update(repoSettings).set({ test_prune: "ready" }).where(eq(repoSettings.repo, REPO_B));
  assert.deepEqual(await ok(A, "prune.file", { at }), { filed: [], errors: [] }, "nor a pruning task");
  await db.update(repoSettings).set({ test_prune: "off" }).where(eq(repoSettings.repo, REPO_B));
  await db.update(repoSettings).set({ ci_intake: "ready" }).where(eq(repoSettings.repo, REPO_B));
  assert.deepEqual(await ok(A, "ci.file", { repo: REPO_B, sha: "c1", branch: "main", failed: [{ name: "build" }], at }), { skipped: "the repo is not registered or is disabled" }, "no CI task in a repository out of its reach");
  await db.update(repoSettings).set({ ci_intake: "off" }).where(eq(repoSettings.repo, REPO_B));
  for (const repo of [REPO_B, REPO_B.toUpperCase(), "key-owner/unregistered"]) assert.equal((await call(A, "github.token", { repo })).status, 409, `no GitHub token for ${repo}`);
  assert.deepEqual(mintedFor, []);
  assert.equal((await ok(A, "github.token", { repo: REPO_A.toUpperCase() })).token, `ghs_${REPO_A}`, "but one for a repository it works in, under its registered name");
  const [draftB] = await ok(B, "board.ready");
  assert.equal(draftB!.externalId, taskB);
  assert.deepEqual((await ok(A, "jobs.claim", { ready: [{ source: "board", draft: { ...draftB!, person: ANN }, target: REPO_A }], targets: [REPO_A], maxInFlight: 9 })).claimed, [], "a task of someone else is not claimed by calling it one's own");
  const failedB = linearJob("key-held-b", "KEY-1");
  const redraft = { externalId: "key-held-b", key: "KEY-1", title: "t", url: "u", description: null, writeback: failedB.writeback, sourceState: failedB.source_state } as never;
  assert.deepEqual((await ok(A, "jobs.claim", { ready: [{ source: "linear", draft: redraft, target: REPO_A }], targets: [REPO_A], maxInFlight: 9 })).claimed, [], "nor is a job another machine works on");
  assert.deepEqual([await ok(A, "board.tags", heldB), await ok(A, "board.stops", others), await ok(A, "board.stop", taskB), await ok(A, "board.image", { key: "KEY-1", image: randomUUID() })], [[], [], { stop: false }, null]);
  assert.equal(await ok(A, "intents.reviewedJob", { id: "key-merge-b", job_id: heldB, pr_url: null }), "elsewhere");
  assert.equal((await call(A, "linear.comment", { id: heldB, comment: "c" })).status, 409);
  await ok(A, "jobs.releaseFeedback", { id: heldB, feedback: "f" });
  assert.deepEqual(await ok(A, "prefs.of", [BEN]), []);
  await db.update(machines).set({ max_jobs: 7 }).where(eq(machines.id, M.ben));
  assert.deepEqual([await ok(A, "machine.maxJobs"), await ok(B, "machine.maxJobs")], [null, 7], "each machine reads its own limit");
  await db.update(machines).set({ max_jobs: null }).where(eq(machines.id, M.ben));
  assert.deepEqual((await ok(A, "runs.unclaimed")).filter((r) => r.session_id === "key-session-b"), []);
  assert.deepEqual(
    Object.keys(RUNNER_OPS).filter((name) => !asked.has(name)).sort(),
    [
      // About the asking machine only, or a broadcast every machine closes.
      "intents.closeBroadcast", "intents.expirePairings", "intents.receipt", "intents.recordReceipt", "jobs.inFlight", "live.queries", "machine.heartbeat", "machine.inventory", "machine.uninstalled",
      // The factory's settings, and which logins and sandboxes are in use, by names the machine already has.
      "machines.harnesses", "repos.register", "sandboxes.owned", "settings.read", "slots.leased", "slots.releaseOrphans",
    ],
    "a new operation needs a case above for what another machine's key can't do with it",
  );

  // --- and ingest, with the token its agents hold
  const report = async (token: string, ...sent: Record<string, unknown>[]) => {
    const res = await fetch(`${panel}/ingest`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(sent.map((e, i) => ({ eventId: `key-event-${randomUUID()}-${i}`, sessionId: "key-session-new", at: Date.now(), ...e }))) });
    return { status: res.status, body: (await res.json()) as { inserted: number; refused: { reason: string }[]; spend: Record<string, number> } };
  };
  const token = reportToken(A.key);
  const stage = { kind: "stage", stage: "verifying", summary: "Checking." };
  const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, model: "claude-opus-5-5" };
  for (const [what, event] of Object.entries({
    "a stage of its job": { ...stage, jobKey: "KEY-1", branch: "factory/KEY-1" },
    "a stage of a job that waits for it": { ...stage, jobKey: "KEY-2" },
    "a thread on its branch": { kind: "session_start", cwd: "/x", branch: "factory/KEY-1" },
    "what its session spent": { kind: "usage", sessionId: "key-session-b", usage },
    "the end of its session": { kind: "session_end", sessionId: "key-session-b" },
    "an image for it": { kind: "screenshot", jobKey: "KEY-1", stageEventId: "key-x", file: "a.png", contentType: "image/png", data: "iVBORw0KGgo=" },
    "its evidence": { kind: "evidence", jobKey: "KEY-1", sha: "b".repeat(40), attempt: 1, repo: REPO_B, clean: true, producer: "agent", source: "recipe", checks: [] },
  })) {
    const { status, body } = await report(token, event);
    if (status === 400) assert.fail(`${what}: the event is not one ingest takes: ${JSON.stringify(body)}`);
    assert.deepEqual([status, body.inserted, body.refused.length], [200, 0, 1], `ingest refuses ${what} from another machine, and answers so the outbox lets go of it`);
  }
  assert.deepEqual(await bens(), before, "after all of that nothing of Ben's changed");
  const mixed = await report(token, { ...stage, jobKey: "KEY-1", branch: "factory/KEY-1" }, { ...stage, sessionId: "key-session-a", jobKey: "KEY-3", branch: "factory/KEY-3" });
  assert.deepEqual([mixed.body.inserted, mixed.body.refused.length], [1, 1], "its own report in the same batch still counts");
  assert.equal((await jobRow("KEY-3")).stage, "verifying");
  assert.equal((await report("wrong", { ...stage, jobKey: "KEY-3" })).status, 401);
  assert.equal((await report(process.env.FACTORY_INGEST_SECRET!, { kind: "session_start", sessionId: "key-session-old", cwd: "/x" })).status, 200, "a machine from before there were keys still reports");

  // --- its own work goes as before: claim, launch, stop, answer, merge
  const [draftA] = await ok(A, "board.ready");
  const claimed = await ok(A, "jobs.claim", { ready: [{ source: "board", draft: draftA!, target: REPO_A }], targets: [REPO_A], maxInFlight: 9 });
  assert.deepEqual(claimed.claimed, [draftA!.key]);
  assert.equal(await ok(A, "jobs.claimLaunch", { key: draftA!.key, marker: "launching:a", repos: [REPO_A], maxInFlight: 9 }), true);
  assert.equal((await jobRow(draftA!.key)).machine_id, M.ann, "the launch is the machine's by its key, not by what it says");
  const mine = jobId("board", taskA);
  await ok(A, "board.tell", { id: mine, reported: { ...reported, stage_event_id: null }, what: { kind: "claimed" } });
  assert.ok(await ok(A, "jobs.patch", { id: mine, set: { t3_thread_id: "thread-a", stage: "waiting", question: "Which?" } }));
  assert.equal(await ok(A, "jobs.claimReplies", { id: mine, replyIds: ["r1"], answer: "This one", at }), true);
  assert.equal((await jobRow(draftA!.key)).answer, "This one");
  assert.equal(await ok(A, "intents.lease", "key-stop-a"), true);
  const own = await jobRow("KEY-3");
  assert.equal(await ok(A, "jobs.advanceStop", { id: own.id, from: stopped, next: { ...stopped, state: "confirmed" } }), true);
  await ok(A, "intents.finish", { id: "key-stop-a", attempts: 1, handled_at: at, retry_at: null, result: "{}", keep: true });
  assert.equal((await ok(A, "jobs.patch", { id: mine, set: { stage: "merged", stage_at: at }, audit }))!.stage, "merged");
  assert.equal((await db.select().from(auditLog).where(eq(auditLog.job_id, mine))).length, 1);
  assert.equal((await ok(B, "jobs.patch", { key: "KEY-1", set: { stage: "verifying" } }))!.stage, "verifying", "and Ben's machine works on Ben's");

  // --- uninstalling a runner from the page
  const machineRow = async (id: string) => (await db.select().from(machines).where(eq(machines.id, id)))[0]!;
  const beat = (as: { key: string; id: string }, when = new Date()) => ok(as, "machine.heartbeat", { name: as.id, heartbeat: { cpu: "unknown", memory: "unknown", disk: "unknown", capacity: "unknown" }, at: when });
  assert.deepEqual([await beat(A), await beat(B)], [{ uninstall: false }, { uninstall: false }]);
  assert.equal((await askUninstall(by(ann), M.ben)).ok, false, "nobody uninstalls the runner of someone else");
  assert.equal((await askUninstall(by(boss), M.ben)).ok, false, "not even an admin");
  assert.equal((await askUninstall(by(ben), M.ben, Date.now() + ONLINE_WINDOW_MS + 60_000)).ok, false, "an offline machine would find the order when it is back");
  assert.equal((await machineRow(M.ben)).uninstall_asked_at, null);
  assert.equal((await askUninstall(by(ben), M.ben)).ok, true);
  assert.deepEqual([await beat(A), await beat(B)], [{ uninstall: false }, { uninstall: true }], "only the machine it is about is told");
  await db.update(machines).set({ uninstall_asked_at: new Date(Date.now() - UNINSTALL_WINDOW_MS - 1_000) }).where(eq(machines.id, M.ben));
  assert.deepEqual(await beat(B), { uninstall: false }, "an old order reaches no runner");
  assert.equal((await askUninstall(by(ben), M.ben)).ok, true);
  await ok(A, "machine.uninstalled", { at: new Date() });
  assert.ok((await machineRow(M.ben)).uninstall_asked_at, "a machine speaks only for itself");
  await ok(B, "machine.uninstalled", { at: new Date() });
  const goneB = await machineRow(M.ben);
  assert.deepEqual([goneB.uninstall_asked_at, isUninstalled(goneB)], [null, true]);
  assert.deepEqual([await beat(A), await beat(B)], [{ uninstall: false }, { uninstall: false }], "a runner installed again keeps running");
  assert.equal(isUninstalled(await machineRow(M.ben)), false, "and is no longer shown as uninstalled");

  // --- revoking one machine
  assert.equal((await revokeKey(by(ann), M.ann)).ok, true);
  assert.equal((await call(A, "jobs.find", {})).status, 401, "a revoked key opens nothing");
  assert.equal((await report(token, { ...stage, sessionId: "key-session-a", jobKey: "KEY-3" })).status, 401, "nor does what its agents report with");
  assert.equal((await call(B, "jobs.find", {})).status, 200, "the other machine doesn't notice");
  assert.deepEqual(await keyedMachines(db, [M.ann, M.ben]), [M.ben]);
  const again = await issueKey(by(ann), M.ann);
  const third = await issueKey(by(ann), M.ann);
  assert.equal((await call({ key: again.key!, id: M.ann }, "jobs.find", {})).status, 401, "a new key ends the one before it");
  A = { key: third.key!, id: M.ann };
  assert.deepEqual((await ok(A, "jobs.find", { keys: ["KEY-3"] })).map((j) => j.key), ["KEY-3"], "and the machine still has its jobs");

  // Whose key it is follows whose the machine is.
  assert.equal((await shareWithProject(by(ben), M.ben, Q)).ok, true);
  assert.equal((await issueKey(by(ann), M.ben)).ok, false);
  const shared = await issueKey(by(ben), M.ben);
  assert.ok(shared.ok, "whoever runs the project manages the key of a machine shared with it");
  assert.equal((await shareWithProject(by(ben), M.ben, null)).ok, true);

  // --- scripts/connect-machine.ts and a runner with nothing but the key
  const config = join(home, "config", "config.json");
  mkdirSync(join(home, "config"));
  writeFileSync(config, JSON.stringify({ ingestUrl: `${panel}/ingest`, factory: { machineId: M.ann, maxInFlight: 2 } }));
  // What a runner machine has: no database variable, and no sign that this is a regression run.
  const bare = Object.fromEntries(Object.entries(process.env).filter(([name]) => /^(path|pathext|systemroot|comspec|temp|tmp|lang)$/i.test(name)));
  const env: NodeJS.ProcessEnv = {
    ...bare,
    NODE_ENV: "production",
    HOME: home,
    USERPROFILE: home,
    APPDATA: home,
    LOCALAPPDATA: home,
    FACTORY_STATE_DIR: join(home, "state"),
    PROJECTHUB_FACTORY_CONFIG: config,
    GITHUB_API_URL: `${panel}/github`,
    PROJECTHUB_FACTORY_GITHUB_APP: join(home, "github-app.json"),
    // Bun reads .env.local by itself; where one names a database, the runner has to do without it all the same.
    DATABASE_URL: "",
    DATABASE_URL_UNPOOLED: "",
  };
  assert.ok(![TEST_BRANCH_ENV, TEST_ENDPOINT_ENV].some((name) => name in env));
  const run = (args: string[], stdin = "") =>
    new Promise<{ code: number | null; out: string }>((resolve) => {
      const child = spawn(process.execPath, args, { cwd: join(import.meta.dirname, ".."), env, windowsHide: true });
      const timer = setTimeout(() => child.kill(), 90_000);
      let out = "";
      for (const stream of [child.stdout, child.stderr]) stream.on("data", (data: Buffer) => void (out += data.toString()));
      child.on("close", (code) => (clearTimeout(timer), resolve({ code, out })));
      child.stdin.end(stdin);
    });
  const keyless = await run(["runner/index.ts", "--once"]);
  assert.equal(keyless.code, 1, "without a key the runner stops at once");

  const wrong = await run(["scripts/connect-machine.ts", "--panel", panel], `${shared.key}\n`);
  assert.equal(wrong.code, 1, "another machine's key is not taken");
  assert.match(wrong.out, /another machine's/);
  assert.ok(!readFileSync(config, "utf8").includes("pfm_"));
  const connected = await run(["scripts/connect-machine.ts", "--panel", panel], `${A.key}\n`);
  assert.equal(connected.code, 0, connected.out);
  assert.ok(connected.out.includes(M.ann) && !connected.out.includes(A.key), "it prints the machine ID and never the key");
  const saved = JSON.parse(readFileSync(config, "utf8")) as Record<string, unknown>;
  assert.deepEqual(saved, { ingestUrl: `${panel}/ingest`, factory: { machineId: M.ann, maxInFlight: 2 }, secret: reportToken(A.key), machineKey: A.key, panelUrl: panel }, "the rest of the config stays");
  if (process.platform !== "win32") assert.equal(statSync(config).mode & 0o777, 0o600);

  const pass = await run(["runner/index.ts", "--once"]);
  assert.equal(pass.code, 0, pass.out);
  const steps = pass.out.split("\n").filter((line) => line.startsWith("{")).map((line) => JSON.parse(line) as { event: string; error?: string; result?: Record<string, unknown> });
  const reconcile = steps.find((s) => s.event === "reconcile");
  assert.ok(reconcile?.result, pass.out);
  assert.ok(!/DATABASE_URL|db\/client|ECONNREFUSED/.test(pass.out), "nothing it did reached for a database");
  assert.ok(onGitHub.size > 0 && [...onGitHub].every((seen) => seen.toLowerCase().includes(`${REPO_A}/`) && seen.endsWith(` Bearer ghs_${REPO_A}`)), `without the App's key it works on GitHub with tokens of the panel: ${[...onGitHub].join("; ")}`);
  const [seen] = await db.select().from(machines).where(eq(machines.id, M.ann));
  assert.ok(Date.now() - seen!.last_seen_at.getTime() < 90_000 && seen!.inventory, "the panel sees it online");

  // --- a person who leaves takes their machine's key along
  await db.delete(projectMembers).where(eq(projectMembers.email, ANN));
  await db.transaction((tx) => settleMachines(tx, ANN));
  assert.equal((await call(A, "jobs.find", {})).status, 401);

  console.log("machine key regressions passed");
} finally {
  await clean();
  rmSync(home, { recursive: true, force: true });
}
process.exit(0);
