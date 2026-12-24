import "./test-guard";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq, inArray, like } from "drizzle-orm";
import type { SessionUser } from "../lib/auth/owner";
import type { Capability } from "../lib/auth/roles";

// Who may do what: every action the panel offers, tried by each kind of person, and the Team page's
// own actions. An action is allowed when it isn't refused for who asks, whatever else it answers.

const OWNER = "owner@example.com";
process.env.FACTORY_OWNER_EMAILS = OWNER;

const { db } = await import("../db/client");
const { intents, jobs, members, taskComments, tasks } = await import("../db/schema");
const { linearJob } = await import("./fixtures");
const { archiveJobs, unarchiveJobs } = await import("../lib/archive-actions");
const { can } = await import("../lib/auth/owner");
const { REFUSED } = await import("../lib/auth/roles");
const inbox = await import("../lib/inbox-actions");
const { claimMachine, releaseMachine, shareMachine } = await import("../lib/machine-owner");
const { savePersonDefault, savePersonRepo, savePersonSettings } = await import("../lib/person-settings");
const { memberInputSchema, peopleFor, readPeople, removeMember, saveMember, withAccess } = await import("../lib/members");
const { createJob, uploadJobImage } = await import("../lib/new-job");
const { saveNotifications } = await import("../lib/notifications");
const { makeDefaultRepo, saveRepository } = await import("../lib/repositories");
const { saveSettings } = await import("../lib/settings");
const { jobId, SOURCES } = await import("../lib/sources");
const { requestPairing } = await import("../lib/t3-pairing");
const { backlogTask, cancelTask, editTask, startTask } = await import("../lib/task-actions");

const at = (name: string) => `roles-${name}@example.com`;
const MERGER = at("merger");
const MEMBER = at("member");
const VIEWER = at("viewer");
const clean = async () => {
  await db.delete(members).where(like(members.email, "roles-%"));
  await db.delete(intents).where(like(intents.job_id, "%:roles-regress-%"));
  await db.delete(jobs).where(like(jobs.external_id, "roles-regress-%"));
};
await clean();
const made: string[] = [];

const session = (email: string, emailVerified = true) => ({ email, emailVerified });
const team = (user: SessionUser | null) => ({ db, user: async () => user });
const owner = session(OWNER);
const add = (email: string, role: string, canMerge = false) => saveMember(team(owner), { email, role, canMerge });

try {
  // --- the Team page's actions
  assert.deepEqual(await add(" Roles-Merger@Example.com ", "member", true), { ok: true, message: `Saved ${MERGER}.` }, "an address is kept in lower case");
  assert.ok((await add(MEMBER, "member")).ok && (await add(VIEWER, "viewer", true)).ok);
  const saved = async (email: string) => (await db.select().from(members).where(eq(members.email, email)))[0];
  assert.deepEqual([(await saved(MERGER))!.can_merge, (await saved(MEMBER))!.can_merge, (await saved(VIEWER))!.can_merge], [true, false, false], "a viewer never merges");
  assert.equal((await saved(MERGER))!.updated_by, OWNER);
  assert.equal((await add(OWNER, "viewer")).ok, false, "an owner can't be made less");
  assert.equal((await add("Owner@Example.com", "member")).ok, false, "in any case");
  assert.equal(await saved(OWNER), undefined);
  assert.equal((await add("nope", "member")).ok, false, "an address is needed");
  assert.equal((await add(at("boss"), "owner")).ok, false, "nobody is made an owner here");
  assert.equal(memberInputSchema.safeParse({ email: MEMBER, role: "member" }).success, false, "the switch is always said");

  // --- who a session is
  const who = async (email: string, verified = true) => withAccess(db, session(email, verified));
  const people: Record<string, { user: SessionUser | null; may: readonly Capability[] }> = {
    anonymous: { user: await withAccess(db, null), may: [] },
    stranger: { user: await who("stranger@example.com"), may: [] },
    "forged session": { user: await withAccess(db, { ...session("stranger@example.com"), access: { role: "owner", canMerge: true }, role: "owner", canMerge: true } as SessionUser), may: [] },
    "unverified owner": { user: await who(OWNER, false), may: [] },
    "unverified member": { user: await who(MERGER, false), may: [] },
    viewer: { user: await who(VIEWER), may: ["view"] },
    "forged viewer": { user: await withAccess(db, { ...session(VIEWER), access: { role: "member", canMerge: true } } as SessionUser), may: ["view"] },
    member: { user: await who(MEMBER), may: ["view", "work"] },
    "member who may merge": { user: await who("ROLES-merger@example.com"), may: ["view", "work", "merge"] },
    owner: { user: await who(OWNER), may: ["view", "work", "merge", "admin"] },
  };
  for (const [name, { user, may }] of Object.entries(people)) {
    for (const capability of ["view", "work", "merge", "admin"] as const) assert.equal(can(user, capability), may.includes(capability), `${name}: ${capability}`);
  }
  assert.equal(can({ ...session(MERGER, false), access: { role: "member", canMerge: true } }, "view"), false, "access counts for nothing before the email is verified");

  // --- every action, by every one of them
  const key = `ROLES-${Date.now() % 1_000_000}`;
  const job = jobId("linear", "roles-regress-1");
  await db.insert(jobs).values(linearJob("roles-regress-1", key, { person: MERGER, stage: "pr", pr_url: "https://github.com/o/r/pull/1", stage_at: new Date() }));
  const nowhere = "roles-regress-none";
  const missing = randomUUID();
  const draft = { title: "Show the count", description: "On the button.", kind: "docs" as const, doneWhen: "" };
  const filed: string[] = [];
  const answers: unknown[] = [];
  type Answer = { ok: boolean; message?: string; status?: unknown } | null;
  const actions: { name: string; needs: Capability; refusal: RegExp | null; run: (user: SessionUser | null) => Promise<Answer> }[] = [];
  const action = (needs: Capability, name: string, run: (user: SessionUser | null) => Promise<unknown>, refusal: RegExp | null = /^(You can only view this factory|You can't merge pull requests here|Only the factory owner can)/) =>
    actions.push({ name, needs, refusal, run: run as (user: SessionUser | null) => Promise<Answer> });
  const newJob = (user: SessionUser | null) => ({
    user: async () => user,
    file: async (_: unknown, by: string) => (filed.push(by), { key: "TASK-0", url: "u" }),
    harnesses: async () => null,
    registry: async () => [],
    people: (asker: SessionUser | null | undefined) => peopleFor(db, asker),
  });
  const inboxDeps = (user: SessionUser | null) => ({ ...team(user), reply: async (...said: unknown[]) => void answers.push(said), newJob: newJob(user) });
  const taskDeps = (user: SessionUser | null) => ({ ...team(user), newJob: newJob(user) });
  const gone = jobId("linear", nowhere);

  action("work", "file a task", (u) => createJob(newJob(u), { ...draft, requestId: randomUUID() }));
  action("work", "add an image", (u) => uploadJobImage({ user: async () => u, upload: async () => "![x](y)" }, new File(["x"], "x.png", { type: "image/png" })));
  action("work", "start a task", (u) => startTask(taskDeps(u), missing));
  action("work", "move a task back", (u) => backlogTask(taskDeps(u), missing));
  action("work", "cancel a task", (u) => cancelTask(taskDeps(u), missing));
  action("work", "edit a task", (u) => editTask(taskDeps(u), missing, { ...draft }));
  action("work", "answer", (u) => inbox.answerQuestion(inboxDeps(u), gone, randomUUID(), "yes"));
  action("work", "request changes", (u) => inbox.requestChanges(inboxDeps(u), gone, randomUUID(), "more"));
  action("work", "file a follow-up", (u) => inbox.fileFollowUp(inboxDeps(u), gone, randomUUID(), "Fix the check that failed"));
  action("work", "close", (u) => inbox.closeJob(inboxDeps(u), gone, randomUUID(), ""));
  action("work", "retry", (u) => inbox.retryFailed(inboxDeps(u), gone, randomUUID(), ""));
  action("work", "retry a stop", (u) => inbox.retryStop(inboxDeps(u), gone, randomUUID()));
  action("work", "dismiss", (u) => inbox.dismissJob(inboxDeps(u), gone));
  action("work", "follow an intent", (u) => inbox.intentOutcome(team(u), `panel:close_job:${missing}`));
  action("work", "archive", (u) => archiveJobs(team(u), [gone]));
  action("work", "unarchive", (u) => unarchiveJobs(team(u), [gone]));
  const mine = (user: SessionUser | null) => ({ ...team(user), registry: async () => [], harnesses: async () => null });
  action("work", "claim a machine", (u) => claimMachine(team(u), nowhere));
  action("work", "release a machine", (u) => releaseMachine(team(u), nowhere));
  action("work", "change their own settings", (u) => savePersonSettings(mine(u), {}));
  action("work", "change a repository for themselves", (u) => savePersonRepo(mine(u), {}));
  action("work", "pick their own default repository", (u) => savePersonDefault(mine(u), {}));
  action("merge", "approve in the inbox", (u) => inbox.approveMerge(inboxDeps(u), job, randomUUID(), "head"));
  action("merge", "approve in run detail", (u) => inbox.approveFromRunDetail(inboxDeps(u), job, randomUUID(), "head"));
  action("admin", "share a machine", (u) => shareMachine(team(u), nowhere, true));
  action("admin", "change settings", (u) => saveSettings({ ...team(u) } as unknown as Parameters<typeof saveSettings>[0], {}));
  action("admin", "change a repository", (u) => saveRepository({ ...team(u) } as unknown as Parameters<typeof saveRepository>[0], {}));
  action("admin", "pick the default repository", (u) => makeDefaultRepo({ ...team(u) } as unknown as Parameters<typeof makeDefaultRepo>[0], {}));
  action("admin", "change notifications", (u) => saveNotifications({ ...team(u) } as unknown as Parameters<typeof saveNotifications>[0], {}));
  action("admin", "open a sandbox's T3", (u) => requestPairing({ ...team(u) } as unknown as Parameters<typeof requestPairing>[0], gone));
  action("admin", "add to the team", (u) => saveMember(team(u), { email: "nope", role: "member", canMerge: false }));
  action("admin", "take off the team", (u) => removeMember(team(u), at("nobody")));

  for (const [name, { user, may }] of Object.entries(people)) {
    for (const { name: what, needs, refusal, run } of actions) {
      const answer = await run(user);
      const refused = refusal!.test(answer?.message ?? "");
      assert.equal(refused, !may.includes(needs), `${name} asks to ${what}: ${JSON.stringify(answer)}`);
    }
  }
  assert.deepEqual([...new Set(filed.map((by) => by.toLowerCase()))].sort(), [OWNER, MEMBER, MERGER].sort(), "only those who may work file");
  const recorded = await db.select().from(intents).where(eq(intents.job_id, job));
  assert.equal(recorded.length, 4, "two approvals each from the owner and the member who may merge");
  assert.deepEqual([...new Set(recorded.map((i) => (JSON.parse(i.detail!) as { actor: string }).actor.toLowerCase()))].sort(), [OWNER, MERGER].sort(), "recorded in their name");

  assert.deepEqual(await inbox.approveMerge(inboxDeps(people.member!.user), job, randomUUID(), "head"), { ok: false, message: REFUSED.merge }, "a member without the switch is told why");
  assert.deepEqual(await inbox.approveMerge(inboxDeps(people.viewer!.user), job, randomUUID(), "head"), { ok: false, message: REFUSED.work });
  const pulls = { pullRequest: async () => ({ state: "open" as const, baseRef: "main", title: "t", headSha: "h", mergeable: "mergeable" as const }), pullFiles: async () => [] };
  for (const [name, { user, may }] of Object.entries(people)) {
    assert.equal((await inbox.mergeTarget({ ...team(user), pulls }, job)) !== null, may.includes("merge"), `${name}: the merge dialog`);
  }

  // --- who answered is kept
  const taskId = randomUUID();
  made.push(taskId);
  await SOURCES.board.file!({ ...draft, requestId: taskId, backlog: true }, MEMBER);
  await db.insert(jobs).values({
    ...linearJob("roles-regress-board", `${key}-B`, { person: MEMBER, stage: "waiting", question: "Which?", stage_at: new Date() }),
  });
  await inbox.answerQuestion(inboxDeps(people.member!.user), jobId("linear", "roles-regress-board"), randomUUID(), "The first");
  assert.equal((answers.at(-1) as unknown[])[3], MEMBER, "the source hears who answered");
  const boardJob = { external_id: taskId, stage_event_id: null } as unknown as Parameters<NonNullable<typeof SOURCES.board.reply>>[0];
  await SOURCES.board.reply!(boardJob, "r1", "The first", MEMBER);
  assert.equal((await db.select().from(taskComments).where(eq(taskComments.task_id, taskId)))[0]!.author, MEMBER, "and the Board shows it");

  // --- who a task can be assigned to
  assert.deepEqual((await readPeople(db)).filter((e) => e === OWNER || e.startsWith("roles-")), [OWNER, MEMBER, MERGER], "the owners first, and no viewer");
  const assign = (assignee: string) => createJob(newJob(owner), { ...draft, requestId: randomUUID(), assignee });
  assert.equal((await assign(MEMBER)).ok, true);
  assert.deepEqual(await assign(VIEWER), { ok: false, status: 400, message: `${VIEWER} can't be assigned tasks here.` });
  assert.equal((await assign("stranger@example.com")).ok, false);

  // --- changes count from the next request
  assert.ok((await add(MERGER, "viewer", true)).ok);
  assert.equal(can(await who(MERGER), "work"), false, "a member made a viewer");
  assert.ok((await saveMember(team(owner), { email: MERGER, role: "member", canMerge: (await saved(MERGER))!.can_merge })).ok);
  assert.deepEqual([can(await who(MERGER), "work"), can(await who(MERGER), "merge")], [true, false], "made a member again, they don't merge until told so");
  assert.deepEqual(await removeMember(team(owner), "Roles-Member@example.com"), { ok: true, message: `Removed ${MEMBER}.` });
  assert.equal(can(await who(MEMBER), "view"), false, "someone removed sees nothing");
  assert.equal((await removeMember(team(owner), MEMBER)).ok, false, "and is removed once");
  const edit = (assignee: string) => editTask(taskDeps(owner), taskId, { ...draft, title: "Show the total", assignee });
  assert.equal((await db.select().from(tasks).where(eq(tasks.id, taskId)))[0]!.assignee, MEMBER, "their task stays theirs");
  assert.equal((await edit(MEMBER)).ok, true, "and can still be edited");
  assert.deepEqual(await edit(VIEWER), { ok: false, message: `${VIEWER} can't be assigned tasks here.` }, "but not given to someone who can't work");
} finally {
  await clean();
  if (made.length > 0) {
    await db.delete(taskComments).where(inArray(taskComments.task_id, made));
    await db.delete(tasks).where(inArray(tasks.id, made));
  }
}

console.log("roles regressions passed");
process.exit(0);
