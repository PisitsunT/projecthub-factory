import "./test-guard";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq, inArray, like, or, sql } from "drizzle-orm";
import type { RepoSettingsRow } from "../db/schema";
import type { SessionUser } from "../lib/auth/owner";

// Two members of a project side by side: each sees and changes only the work they filed or have there
// and the tasks from GitHub issues, its owner all of it, and neither anything of another project.
// Nobody sees another's machine, their jobs run on their own, and what they set applies to their
// jobs alone.

const BOSS = "admin@example.com";
process.env.FACTORY_ADMIN_EMAILS = BOSS;
process.env.NEXT_PUBLIC_LIVE_UPDATES = "on";
process.env.NEON_AUTH_BASE_URL ??= "https://auth.invalid/neondb/auth";
process.env.NEON_AUTH_COOKIE_SECRET ??= "x".repeat(32);

const { db } = await import("../db/client");
const { agents, intents, jobs, jobEvidence, machines, members, personRepos, personSettings, projectMembers, projects, repoSettings, runs, taskComments, tasks } = await import("../db/schema");
const { linearJob } = await import("./fixtures");
const { auth } = await import("../lib/auth/server");
const { archiveJobs } = await import("../lib/archive-actions");
const inbox = await import("../lib/inbox-actions");
const live = await import("../lib/live-queries");
const { checkMachine, claimMachine, machineFor, mayRun, releaseMachine, shareMachine } = await import("../lib/machine-owner");
const { peopleFor, withAccess } = await import("../lib/members");
const { inProject } = await import("../lib/people");
const { registryFor, removeProjectPerson, saveProjectPerson } = await import("../lib/projects");
const { TEST_MACHINE_ID } = await import("../lib/config");
const { createJob } = await import("../lib/new-job");
const { launchDefaults, readPrefs, savePersonDefault, savePersonRepo, savePersonSettings } = await import("../lib/person-settings");
const { NO_PREFS, personalRegistry } = await import("../lib/personal-registry");
const { readRegistry, readRepoStats } = await import("../lib/repositories");
const { jobId, SOURCES } = await import("../lib/sources");
const { backlogTask, cancelTask, editTask, finishTask, startTask } = await import("../lib/task-actions");
const { NO_OVERRIDES } = await import("../lib/ticket-overrides");
const ops = await import("../runner/ops");

ops.ingestClient.post = async () => ({ refused: [] }) as never;
const stamp = Date.now() % 1_000_000;
const ANN = "per-ann@example.com";
const BEN = "per-ben@example.com";
const VIEWER = "per-viewer@example.com";
const LEAD = "per-lead@example.com";
const ADMIN = "per-admin@example.com";
const REPO = "per-person/app";
const OTHER_REPO = "per-person/other";
const [P, Q] = ["per-project", "per-other-project"] as const;
const M = { ann: `per-ann-${stamp}`, ben: `per-ben-${stamp}`, shared: `per-shared-${stamp}`, free: `per-free-${stamp}` };

const made: string[] = [];
const clean = async () => {
  await db.delete(members).where(like(members.email, "per-%"));
  await db.delete(projects).where(like(projects.id, "per-%"));
  await db.delete(repoSettings).where(like(repoSettings.repo, "per-person/%"));
  await db.delete(personSettings).where(like(personSettings.email, "per-%"));
  await db.delete(personRepos).where(like(personRepos.email, "per-%"));
  await db.delete(machines).where(like(machines.id, "per-%"));
  await db.update(machines).set({ shared: false }).where(eq(machines.id, TEST_MACHINE_ID));
  await db.delete(agents).where(like(agents.session_id, "per-person-%"));
  await db.delete(runs).where(like(runs.session_id, "per-person-%"));
  const ids = made.map((id) => jobId("board", id));
  await db.delete(intents).where(or(like(intents.job_id, "linear:per-person-%"), ids.length > 0 ? inArray(intents.job_id, ids) : undefined));
  await db.delete(jobs).where(or(like(jobs.external_id, "per-person-%"), ids.length > 0 ? inArray(jobs.id, ids) : undefined));
  await db.delete(jobEvidence).where(like(jobEvidence.job_key, "PER-%"));
  if (made.length > 0) {
    await db.delete(taskComments).where(inArray(taskComments.task_id, made));
    await db.delete(tasks).where(inArray(tasks.id, made));
  }
};
await clean();

const session = (email: string) => ({ email, emailVerified: true });
const signInAs = (email: string) => Object.assign(auth, { getSession: async () => ({ data: { user: session(email) }, error: null }) });
const taskOf = async (id: string) => (await db.select().from(tasks).where(eq(tasks.id, id)))[0]!;
const jobOf = async (id: string) => (await db.select().from(jobs).where(eq(jobs.id, id as never)))[0]!;
const runOf = async (id: string) => (await db.select().from(runs).where(eq(runs.session_id, id)))[0]!;
const agentOf = async (id: string) => (await db.select().from(agents).where(eq(agents.tool_use_id, id)))[0]!;

try {
  await db.insert(members).values({ email: ADMIN, role: "admin", updated_by: BOSS });
  await db.insert(projects).values([P, Q].map((id) => ({ id, name: id, updated_by: BOSS })));
  await db.insert(projectMembers).values([
    { project_id: P, email: ANN, role: "member", can_merge: true, updated_by: BOSS },
    { project_id: P, email: BEN, role: "member", can_merge: true, updated_by: BOSS },
    { project_id: P, email: VIEWER, role: "viewer", updated_by: BOSS },
    { project_id: P, email: LEAD, role: "owner", updated_by: BOSS },
  ]);
  await db.insert(repoSettings).values([
    { repo: REPO, project_id: P, updated_at: new Date(), updated_by: BOSS },
    { repo: OTHER_REPO, project_id: Q, updated_at: new Date(), updated_by: BOSS },
  ]);
  // REPO is the default one the forms offer, so what is filed here without a repository goes to it.
  const registry = (await readRegistry(db)).filter((r) => r.repo.startsWith("per-person/")).map((r) => ({ ...r, is_default: r.repo === REPO }));
  const [ann, ben, viewer, lead, boss] = (await Promise.all([ANN, BEN, VIEWER, LEAD, BOSS].map((e) => withAccess(db, session(e))))) as [SessionUser, SessionUser, SessionUser, SessionUser, SessionUser];
  const newJob = (user: SessionUser) => ({
    user: async () => user,
    file: (draft: never, by: string) => SOURCES.board.file!(draft, by),
    harnesses: async () => null,
    registry: async (asker: SessionUser | null | undefined) => registryFor(asker, registry, "work"),
    people: async (asker: SessionUser | null | undefined, project: string | null) => inProject(await peopleFor(db, asker), project),
  });
  const deps = (user: SessionUser) => ({ db, user: async () => user, reply: async () => undefined, newJob: newJob(user) });
  const file = async (user: SessionUser, extra: object = {}) => {
    const id = randomUUID();
    made.push(id);
    const outcome = await createJob(newJob(user) as never, { title: "A task", description: "Do it", kind: "chore", requestId: id, ...extra });
    assert.ok(outcome.ok, JSON.stringify(outcome));
    return { id, key: outcome.identifier };
  };

  // --- the triggers of migrations 0045 and 0046 keep person and created_by on a job, its runs and their agents
  {
    for (const [by, kept] of [["Per-Ann@Example.com", ANN], ["github:Some-One", "github:Some-One"]] as const) {
      const id = randomUUID();
      made.push(id);
      await db.insert(tasks).values({ id, title: "A", description: "", status: "backlog", overrides: NO_OVERRIDES, created_by: by });
      assert.equal((await taskOf(id)).created_by, kept, "an email is kept in lower case, a GitHub login as it is");
    }
    const t = await file(ann, { backlog: true });
    await db.update(tasks).set({ assignee: "Per-Ann@Example.com" }).where(eq(tasks.id, t.id));
    assert.equal((await taskOf(t.id)).assignee, ANN, "an assignee is kept in lower case");
    const at = new Date();
    const run = (id: string, key: string | null) => ({ session_id: `per-person-${id}-${stamp}`, job_key: key, started_at: at, last_event_at: at });
    const agent = (id: string) => ({ tool_use_id: `per-person-agent-${id}-${stamp}`, session_id: `per-person-${id}-${stamp}`, started_at: at });
    // The agent and the run first, as a late job row or an out of order event leaves them.
    await db.insert(agents).values(agent("early"));
    await db.insert(runs).values(run("early", t.key));
    assert.equal((await runOf(run("early", null).session_id)).person, null, "a run before its job has nobody");
    await db.insert(jobs).values({ ...linearJob("x", t.key), id: jobId("board", t.id), source: "board", external_id: t.id, writeback: { kind: "board", taskId: t.id } as never, source_state: { announced: true, overrides: NO_OVERRIDES } as never });
    const persons = async (id: string) => [(await jobOf(jobId("board", t.id))).person, (await runOf(run(id, null).session_id)).person, (await agentOf(agent(id).tool_use_id)).person];
    const filers = async (id: string) => [(await jobOf(jobId("board", t.id))).created_by, (await runOf(run(id, null).session_id)).created_by, (await agentOf(agent(id).tool_use_id)).created_by];
    assert.deepEqual(await persons("early"), [ANN, ANN, ANN], "the job takes its task's person and hands it down");
    assert.deepEqual(await filers("early"), [ANN, ANN, ANN], "and who filed it");
    await db.insert(runs).values(run("late", t.key));
    await db.insert(agents).values(agent("late"));
    assert.deepEqual(await persons("late"), [ANN, ANN, ANN], "a run and an agent that come after it take it too");
    await db.update(tasks).set({ assignee: BEN }).where(eq(tasks.id, t.id));
    assert.deepEqual([await persons("early"), await persons("late")], [[BEN, BEN, BEN], [BEN, BEN, BEN]], "all of it moves with the task");
    await db.insert(runs).values(run("linked", null));
    await db.insert(agents).values(agent("linked"));
    await db.update(runs).set({ job_key: t.key }).where(eq(runs.session_id, run("linked", null).session_id));
    assert.deepEqual(await persons("linked"), [BEN, BEN, BEN], "a run linked to the job later");
    await db.update(tasks).set({ assignee: null }).where(eq(tasks.id, t.id));
    assert.deepEqual(await persons("early"), [null, null, null], "and a task nobody has leaves it to nobody");
    for (const id of ["early", "late", "linked"]) assert.deepEqual(await filers(id), [ANN, ANN, ANN], `who filed it stays: ${id}`);
    await db.update(tasks).set({ title: "Renamed" }).where(eq(tasks.id, t.id));
    assert.equal((await jobOf(jobId("board", t.id))).person, null);
  }

  // --- what each sees
  const mk = async (name: string, person: string | null, over: object = {}) => {
    const key = `PER-${stamp}${name.length}${name.charCodeAt(0)}`;
    await db.insert(jobs).values(linearJob(`per-person-${name}-${stamp}`, key, { person, repo: REPO, stage: "pr", pr_url: `https://github.com/${REPO}/pull/1`, stage_at: new Date(), ...over }));
    await db.insert(runs).values({ session_id: `per-person-${name}-${stamp}`, job_key: key, started_at: new Date(), last_event_at: new Date() });
    await db.insert(agents).values({ tool_use_id: `per-person-agent-${name}-${stamp}`, session_id: `per-person-${name}-${stamp}`, started_at: new Date() });
    return { key, id: jobId("linear", `per-person-${name}-${stamp}`), run: `per-person-${name}-${stamp}` };
  };
  const J = { ann: await mk("ann", ANN), ben: await mk("ben", BEN), nobody: await mk("nobody", null), filed: await mk("filed", BEN, { created_by: ANN }), github: await mk("github", null, { created_by: "github:reporter" }), elsewhere: await mk("elsewhere", ANN, { created_by: ANN, repo: OTHER_REPO }) };
  // The run and its agent take created_by from the job like a real one's.
  assert.equal((await runOf(J.filed.run)).created_by, ANN);
  const T = { ann: await file(ann, { backlog: true }), ben: await file(ben, { backlog: true }), nobody: await file(boss, { backlog: true }), filed: await file(ann, { backlog: true, assignee: BEN }), github: await file(boss, { backlog: true }), elsewhere: await file(boss, { backlog: true, repo: OTHER_REPO }) };
  await db.update(tasks).set({ assignee: null }).where(eq(tasks.id, T.nobody.id));
  await db.update(tasks).set({ assignee: null, created_by: "github:reporter" }).where(eq(tasks.id, T.github.id));
  // Hers in a project she isn't on any more.
  await db.update(tasks).set({ assignee: ANN, created_by: ANN }).where(eq(tasks.id, T.elsewhere.id));
  assert.deepEqual([(await jobOf(J.ann.id)).project, (await runOf(J.ann.run)).project, (await taskOf(T.ann.id)).project, (await taskOf(T.elsewhere.id)).project], [P, P, P, Q]);
  assert.deepEqual([(await taskOf(T.filed.id)).assignee, (await taskOf(T.filed.id)).created_by], [BEN, ANN], "a member can file a task for someone else");
  for (const [id, person, shared] of [[M.ann, ANN, false], [M.ben, BEN, false], [M.shared, null, true], [M.free, null, false]] as const) {
    await db.insert(machines).values({ id, name: id, last_seen_at: new Date(), heartbeat: {}, person, shared, any_project: person === null });
  }

  const { assertMachineScope, assertScope } = await import("../lib/auth/server");
  const names = Object.keys(J) as (keyof typeof J)[];
  // Filed by Ann and assigned to Ben, it is in both of their lists. One from a GitHub issue is in everyone's.
  const sees: Record<string, (typeof names)[number][]> = { [ANN]: ["ann", "filed", "github"], [BEN]: ["ben", "filed", "github"], [VIEWER]: ["github"], [LEAD]: names.filter((n) => n !== "elsewhere"), [ADMIN]: names, [BOSS]: names };
  // Nobody, an admin included, sees another person's machine; only an admin sees the new one.
  const seesMachines: Record<string, (keyof typeof M)[]> = { [ANN]: ["ann", "shared"], [BEN]: ["ben", "shared"], [VIEWER]: ["shared"], [LEAD]: ["shared"], [ADMIN]: ["shared", "free"], [BOSS]: ["shared", "free"] };
  const pick = (rows: { v: string | null }[], of: Record<string, string>) => names.filter((n) => rows.some((r) => r.v === of[n]));
  const by = (field: "key" | "id" | "run", from: Record<string, Record<string, string>>) => Object.fromEntries(names.map((n) => [n, from[n]![field]!]));
  const ROUTES = { runs: live.runsQuery, agents: live.agentsOverviewQuery, jobs: live.jobsQuery, tasks: live.tasksQuery } as const;
  const routes = {
    runs: await import("../app/api/live/runs/route"),
    agents: await import("../app/api/live/agents/route"),
    jobs: await import("../app/api/live/jobs/route"),
    tasks: await import("../app/api/live/tasks/route"),
  };
  const machinesRoute = await import("../app/api/live/machines/route");
  type ById = { POST?: unknown; GET?: unknown };
  const at = (route: ById, params: Record<string, string>, query = "") =>
    ((route.POST ?? route.GET) as (r: Request, c: { params: Promise<Record<string, string>> }) => Promise<Response>)(new Request(`http://localhost/x${query}`, { method: route.POST ? "POST" : "GET" }), { params: Promise.resolve(params) });
  const evidence = await import("../app/api/live/jobs/[key]/evidence/route");
  const stages = await import("../app/api/live/jobs/[key]/stages/route");
  const comments = await import("../app/api/live/tasks/[id]/comments/route");
  const task = await import("../app/api/live/tasks/[id]/route");
  const runRoutes = [await import("../app/api/live/runs/agents/route"), await import("../app/api/live/runs/events/route"), await import("../app/api/live/runs/stages/route")];
  const review = await import("../app/api/jobs/[key]/review/route");
  const shots = await import("../app/api/jobs/[key]/screenshots/[index]/route");
  const mergeRoute = await import("../app/api/jobs/[key]/merge-target/route");

  for (const [email, mine] of Object.entries(sees)) {
    signInAs(email);
    const scope = await assertScope();
    assert.deepEqual(pick((await live.jobsQuery(scope)).map((r) => ({ v: r.key })), by("key", J)), mine, `${email}: jobs`);
    assert.deepEqual(pick((await live.runsQuery(scope)).map((r) => ({ v: r.session_id })), by("run", J)), mine, `${email}: runs`);
    assert.deepEqual(pick((await live.agentsOverviewQuery(scope)).map((r) => ({ v: r.session_id })), by("run", J)), mine, `${email}: agents`);
    assert.deepEqual(pick((await live.tasksQuery(scope)).map((r) => ({ v: r.id })), by("id", T)), mine, `${email}: tasks`);
    const machineScope = await assertMachineScope();
    const seen = (await live.machinesQuery(machineScope)).map((m) => m.id);
    assert.deepEqual((Object.keys(M) as (keyof typeof M)[]).filter((n) => seen.includes(M[n])), seesMachines[email], `${email}: machines`);
    const stats = (await readRepoStats(db, scope)).find((s) => s.repo === REPO);
    assert.equal(Number(stats?.open ?? 0), mine.filter((n) => n !== "elsewhere").length, `${email}: a repository's count`);

    // What a list route seals is the scoped query, by its fingerprint.
    const sealed = async (r: Response) => ((await r.json()) as { queryFingerprint: string }).queryFingerprint;
    const gotMachines = await sealed(await machinesRoute.POST());
    assert.ok(gotMachines);
    assert.equal(gotMachines, await sealed(await live.sealedResponse(live.machinesQuery(machineScope))), `${email}: the machines route`);
    if (email !== BOSS) assert.notEqual(gotMachines, await sealed(await live.sealedResponse(live.machinesQuery({ person: BOSS, projects: [], setsUp: true }))), `${email}: the machines route isn't the admin's`);
    for (const [name, route] of Object.entries(routes) as [keyof typeof ROUTES, { POST: () => Promise<Response> }][]) {
      const got = await sealed(await route.POST());
      assert.ok(got);
      assert.equal(got, await sealed(await live.sealedResponse(ROUTES[name](scope))), `${email}: the ${name} route`);
      if (scope !== "all") assert.notEqual(got, await sealed(await live.sealedResponse(ROUTES[name]("all"))), `${email}: the ${name} route isn't everyone's`);
    }

    // By id, someone else's is as missing as one that never was.
    for (const n of names) {
      const ok = mine.includes(n);
      const what = `${email} asks for ${n}'s`;
      assert.equal(await live.jobIdForKey(J[n].key), ok ? J[n].id : undefined, `${what} job`);
      assert.equal(await live.taskIdForKey(T[n].key), ok ? T[n].id : undefined, `${what} task`);
      assert.equal((await live.runJob(J[n].run)) !== null, ok, `${what} run`);
      for (const route of [evidence, stages]) assert.equal((await at(route, { key: J[n].key })).status, ok ? 200 : 404, `${what} job feed`);
      for (const route of [task, comments]) assert.equal((await at(route, { id: T[n].id })).status, ok ? 200 : 404, `${what} task feed`);
      for (const route of runRoutes) assert.equal((await at(route, {}, `?session=${J[n].run}`)).status, ok ? 200 : 404, `${what} run feed`);
      if (ok) continue;
      assert.equal((await at(review, { key: J[n].key })).status, 404, `${what} review`);
      assert.equal((await at(mergeRoute, { key: J[n].key })).status, 404, `${what} merge dialog`);
      assert.deepEqual(await (await at(shots, { key: J[n].key, index: "0" }, "?v=x")).json(), { error: "no such screenshot" });
    }
    if (scope !== "all") assert.equal(await live.runJob("per-person-none"), null, "a run nobody recorded is not a member's to open");
  }

  // --- what each changes: Ann, by Ben's ids
  {
    const before = [await jobOf(J.ben.id), await taskOf(T.ben.id)];
    const d = deps(ann) as never;
    const id = J.ben.id as never;
    const missing = jobId("linear", "per-person-none") as never;
    const acts: [string, (job: never) => Promise<{ ok: boolean; message?: string }>][] = [
      ["approve", (j) => inbox.approveMerge(d, j, randomUUID(), "h")],
      ["merge", (j) => inbox.approveFromRunDetail(d, j, randomUUID(), "h")],
      ["request changes", (j) => inbox.requestChanges(d, j, randomUUID(), "more")],
      ["answer", (j) => inbox.answerQuestion(d, j, randomUUID(), "yes")],
      ["follow up", (j) => inbox.fileFollowUp(d, j, randomUUID(), "Fix the check that failed")],
      ["close", (j) => inbox.closeJob(d, j, randomUUID(), "")],
      ["retry", (j) => inbox.retryFailed(d, j, randomUUID(), "")],
      ["retry the stop", (j) => inbox.retryStop(d, j, randomUUID())],
      ["dismiss", (j) => inbox.dismissJob(d, j)],
      ["archive", (j) => archiveJobs(d, [j])],
    ];
    for (const [what, run] of acts) {
      const theirs = await run(id);
      const none = await run(missing);
      assert.equal(theirs.ok, false, what);
      assert.equal(theirs.message?.replace(id, "X"), none.message?.replace(missing, "X"), `${what} tells someone else's job from a missing one`);
    }
    const none = randomUUID();
    const draft = { title: "Mine now", description: "Do it", kind: "chore", doneWhen: "" };
    for (const [what, run] of [
      ["start", (t) => startTask(d, t)],
      ["move back", (t) => backlogTask(d, t)],
      ["cancel", (t) => cancelTask(d, t)],
      ["mark done", (t) => finishTask(d, t)],
      ["edit", (t) => editTask(d, t, draft)],
      ["edit badly", (t) => editTask(d, t, { ...draft, repo: "no/where", machineId: "nope" })],
    ] as [string, (t: string) => Promise<{ ok: boolean }>][]) {
      const theirs = await run(T.ben.id);
      assert.equal(theirs.ok, false, what);
      assert.deepEqual(theirs, await run(none), `${what}: the same answer as for no task`);
      assert.equal((await run(T.nobody.id)).ok, false, `${what}: nor one nobody has`);
      assert.deepEqual(await run(T.elsewhere.id), await run(none), `${what}: nor her own in a project she left`);
    }
    assert.deepEqual([await jobOf(J.ben.id), await taskOf(T.ben.id)], before, "nothing of Ben's changed");
    assert.equal((await db.select().from(intents).where(eq(intents.job_id, id))).length, 0, "and no intent was recorded");

    // The same on their own works, and only its person may follow it.
    const asked = await inbox.approveMerge(d, J.ann.id as never, randomUUID(), "h");
    assert.ok(asked.ok && asked.intentId, JSON.stringify(asked));
    assert.equal((await inbox.intentOutcome(d, asked.intentId)).status, "pending");
    assert.equal((await inbox.intentOutcome(deps(ben) as never, asked.intentId)).status, "failed");

    // Whoever filed the job another has may act on it too, and both follow what was asked.
    const filer = await inbox.approveMerge(d, J.filed.id as never, randomUUID(), "h");
    assert.ok(filer.ok && filer.intentId, JSON.stringify(filer));
    assert.equal((await inbox.intentOutcome(deps(ben) as never, filer.intentId)).status, "pending");

    // Whoever filed a task gives it to anyone who works, takes it back or leaves it to nobody. Who only has it can't.
    const b = deps(ben) as never;
    const o = deps(boss) as never;
    assert.equal((await createJob(newJob(ann) as never, { ...draft, requestId: randomUUID(), assignee: VIEWER })).ok, false, "not to a viewer");
    assert.ok((await editTask(b, T.filed.id, draft)).ok);
    assert.equal((await taskOf(T.filed.id)).assignee, BEN, "what Ben saves leaves it Ben's");
    for (const other of [ANN, BOSS]) assert.match((await editTask(b, T.filed.id, { ...draft, assignee: other })).message, /Only whoever filed/, `nor does Ben give it to ${other}`);
    assert.ok((await editTask(b, T.filed.id, { ...draft, assignee: BEN })).ok);
    assert.ok((await editTask(d, T.filed.id, { ...draft, assignee: ANN })).ok);
    assert.equal((await taskOf(T.filed.id)).assignee, ANN, "its filer takes it back");
    assert.ok((await editTask(d, T.filed.id, draft)).ok);
    assert.equal((await taskOf(T.filed.id)).assignee, null, "its filer may leave it to nobody");
    assert.equal((await editTask(b, T.filed.id, draft)).ok, false, "and it is gone from Ben");
    assert.ok((await editTask(d, T.filed.id, { ...draft, assignee: BEN })).ok, "but not from Ann");
    const given = await file(boss, { backlog: true, assignee: ANN });
    assert.equal((await editTask(d, given.id, { ...draft, assignee: BEN })).ok, false, "someone who has a task doesn't hand it on");
    assert.equal((await taskOf(given.id)).assignee, ANN);
    assert.ok((await editTask(o, given.id, { ...draft, assignee: BEN })).ok);
    assert.equal((await startTask(d, given.id)).ok, false, "and no longer sees one they didn't file");
    assert.ok((await editTask(o, T.filed.id, { ...draft, assignee: ANN })).ok, "an admin moves any task");
    assert.ok((await editTask(deps(lead) as never, T.filed.id, { ...draft, assignee: BEN })).ok, "and the project's owner any of it");
    assert.equal((await editTask(deps(lead) as never, T.elsewhere.id, { ...draft, assignee: BEN })).ok, false, "but none of another project");

    // One from a GitHub issue is everyone's: any member assigns it, takes it back and starts it.
    const hub = async () => (await taskOf(T.github.id)).assignee;
    for (const [what, as, assignee] of [["gives it to Ben", d, BEN], ["takes it from him", d, ANN], ["takes it from her", b, BEN], ["leaves it to nobody", d, undefined]] as const) {
      assert.ok((await editTask(as, T.github.id, { ...draft, assignee })).ok, what);
      assert.equal(await hub(), assignee ?? null, what);
    }
    const v = deps(viewer) as never;
    for (const refused of [await startTask(v, T.github.id), await editTask(v, T.github.id, draft), await cancelTask(v, T.github.id)]) assert.equal(refused.ok, false, "a viewer only looks");
    assert.ok((await startTask(b, T.github.id)).ok);
    assert.equal(await hub(), BEN, "whoever starts it has it");
    assert.ok((await backlogTask(d, T.github.id)).ok, "and anyone takes it back to the backlog");
    assert.ok((await inbox.approveMerge(d, J.github.id as never, randomUUID(), "h")).ok, "and approves its merge");
    assert.ok((await editTask(d, T.ann.id, { ...draft, assignee: ANN })).ok);
    assert.ok((await startTask(deps(boss) as never, T.nobody.id)).ok);
    assert.equal((await taskOf(T.nobody.id)).assignee, BOSS, "a task nobody has goes to whoever starts it");
    assert.equal((await startTask(deps(viewer) as never, T.ann.id)).ok, false);
  }

  // --- which machine runs whose job
  {
    const may = async (machine: string, person: string | null, target: string | null, project = P as string | null) =>
      (await db.execute<{ ok: boolean }>(sql`select ${mayRun(machine, sql`${person}::text`, sql`${target}::text`, sql`${project}::text`)} as ok`)).rows[0]!.ok;
    const LONE = "per-lone@example.com";
    const table: [string, string | null, string | null, boolean][] = [
      [M.ann, ANN, null, true],
      [M.ann, BEN, null, false],
      [M.ann, null, null, true],
      [M.ann, LONE, null, false],
      [M.ann, ANN, M.free, false],
      [M.ann, ANN, M.ann, true],
      [M.ann, BEN, M.ann, true],
      [M.ben, BEN, M.ann, false],
      [M.shared, ANN, null, false],
      [M.shared, LONE, null, true],
      [M.shared, null, null, true],
      [M.shared, ANN, M.shared, true],
      [M.shared, LONE, M.ann, false],
      [M.free, ANN, null, false],
      [M.free, LONE, null, false],
      [M.free, null, null, false],
      [M.free, ANN, M.free, true],
      ["per-unknown", LONE, null, false],
      ["per-unknown", null, null, false],
      ["per-unknown", LONE, "per-unknown", true],
    ];
    for (const [machine, person, target, want] of table) assert.equal(await may(machine, person, target), want, `${machine} runs ${person ?? "nobody"}'s job pinned to ${target ?? "nothing"}`);
    for (const project of [Q, null]) {
      assert.deepEqual([await may(M.ann, ANN, null, project), await may(M.ann, null, null, project)], [false, false], "her machine works only where she does");
      assert.equal(await may(M.shared, ANN, null, project), true, "elsewhere the shared one takes what is hers");
    }
    const undo = new Error("undo");
    await assert.rejects(
      db.transaction(async (tx) => {
        await tx.update(machines).set({ person: null, shared: false });
        for (const [machine, target, want] of [[M.free, null, true], ["per-unknown", null, true], [M.free, M.ann, false]] as const) {
          for (const person of [ANN, null]) {
            const { rows } = await tx.execute<{ ok: boolean }>(sql`select ${mayRun(machine, sql`${person}::text`, sql`${target}::text`, sql`${P}::text`)} as ok`);
            assert.equal(rows[0]!.ok, want, `with no machine set up, ${machine} runs ${person ?? "nobody"}'s job pinned to ${target ?? "nothing"}`);
          }
        }
        throw undo;
      }),
      undo,
    );
    assert.equal(await machineFor(db, ANN, P), M.ann);
    assert.equal(await machineFor(db, LONE, P), M.shared);
    assert.equal(await machineFor(db, null, P), null);
    for (const id of [M.ann, M.free, M.shared]) assert.equal(await checkMachine(db, id, P, [ANN]), id);
    assert.equal(await checkMachine(db, M.ben, P), M.ben);
    assert.equal(await checkMachine(db, M.ben, P, [ANN, null]), null, "someone else's isn't kept");
    await assert.rejects(checkMachine(db, "per-nope", P), /can run this task/);

    // The claim and the launch keep to it.
    assert.ok((await startTask(deps(ann) as never, T.ann.id)).ok);
    const [wake] = await db.select().from(intents).where(eq(intents.job_id, jobId("board", T.ann.id))).orderBy(sql`${intents.created_at} desc`).limit(1);
    assert.equal(wake!.detail, M.ann, "the claim wakes her machine");
    await db.insert(machines).values({ id: TEST_MACHINE_ID, name: "test", last_seen_at: new Date(), heartbeat: {} }).onConflictDoNothing();
    const claim = () => ops.claim({ sources: [SOURCES.board] as never, repos: async () => [REPO] as never, registry: async () => registry });
    assert.ok(!(await claim()).claimed.includes(T.ann.key), "a machine that isn't hers leaves her task");
    await db.update(machines).set({ person: null }).where(eq(machines.id, M.ann));
    assert.ok(!(await claim()).claimed.includes(T.ann.key), "nor does a new one take it when she has none");
    await db.update(machines).set({ shared: true }).where(eq(machines.id, TEST_MACHINE_ID));
    // Ben has a machine, so his is pinned to this one to be claimed with it.
    await db.update(tasks).set({ status: "ready", machine_id: TEST_MACHINE_ID }).where(eq(tasks.id, T.filed.id));
    const { claimed } = await claim();
    assert.ok(claimed.includes(T.ann.key), "a shared one does");
    assert.ok(claimed.includes(T.filed.key), "and one pinned to it");
    const claimedJob = await jobOf(jobId("board", T.filed.id));
    assert.deepEqual([claimedJob.person, claimedJob.created_by], [BEN, ANN], "a claimed job knows who has it and who filed it");
    for (const who of [ANN, BEN]) assert.ok((await live.jobsQuery({ person: who, all: [], own: [P] })).some((j) => j.key === T.filed.key), `${who} sees it`);
    assert.equal((await jobOf(jobId("board", T.ann.id))).person, ANN);
    const launches = async (machine: string) => (await ops.toLaunch(machine)).some((e) => e.key === T.ann.key);
    assert.deepEqual([await launches(TEST_MACHINE_ID), await launches(M.ben)], [true, false]);
    await db.update(machines).set({ person: ANN }).where(eq(machines.id, M.ann));
    assert.deepEqual([await launches(TEST_MACHINE_ID), await launches(M.ann)], [false, true], "once she has one, only it launches her job");
    const slot = (id: string) => ({ id, repos: [REPO], maxInFlight: 1000 });
    assert.equal(await ops.claimLaunch(T.ann.key, "m1", slot(M.ben) as never), false);
    assert.equal(await ops.claimLaunch(T.ann.key, "m1", slot(M.ann) as never), true);
    await ops.releaseLaunch(T.ann.key, "m1");
    assert.equal((await jobOf(jobId("board", T.ann.id))).machine_id, M.ann, "another machine can't release a launch it doesn't hold");
    await db.update(jobs).set({ t3_thread_id: null, machine_id: null }).where(eq(jobs.key, T.ann.key));
    await db.update(machines).set({ shared: false }).where(eq(machines.id, TEST_MACHINE_ID));
  }

  // --- claiming and releasing a machine
  {
    const as = (user: SessionUser) => ({ db, user: async () => user });
    const personOf = async (id: string) => (await db.select({ p: machines.person }).from(machines).where(eq(machines.id, id)))[0]!.p;
    const pinnedBen = await file(ben, { backlog: true });
    const pinnedAnn = await file(ann, { backlog: true });
    await db.update(tasks).set({ machine_id: M.free }).where(inArray(tasks.id, [pinnedBen.id, pinnedAnn.id]));
    const waiting = await mk("pinned", BEN, { stage: "queued", target_machine_id: M.free });
    const working = await mk("workingx", BEN, { stage: "implementing", target_machine_id: M.free, machine_id: M.free });
    assert.equal((await claimMachine(as(viewer), M.free)).ok, false);
    const missing = await claimMachine(as(ann), "per-nope");
    assert.equal(missing.ok, false);
    for (const id of [M.ben, M.shared]) assert.deepEqual(await claimMachine(as(ann), id), missing, "one that is taken or shared answers as one that doesn't exist");
    assert.equal(await personOf(M.ben), BEN);
    const race = await Promise.all([claimMachine(as(ann), ` ${M.free} `), claimMachine(as(ann), M.free)]);
    assert.equal(race.filter((r) => r.ok).length, 1, "a machine is claimed once");
    assert.equal(await personOf(M.free), ANN);
    assert.deepEqual([(await taskOf(pinnedBen.id)).machine_id, (await taskOf(pinnedAnn.id)).machine_id], [null, M.free], "Ben's task loses its pin, Ann's keeps hers");
    assert.deepEqual([(await jobOf(waiting.id)).target_machine_id, (await jobOf(working.id)).target_machine_id], [null, M.free], "and so does his waiting job, not the one it is working on");
    for (const other of [ben, boss]) assert.equal((await releaseMachine(as(other), M.free)).ok, false, "someone else can't release it, nor an admin");
    assert.equal((await shareMachine(as(boss), M.free, true)).ok, false, "nor can an admin share it");
    assert.ok((await releaseMachine(as(ann), M.free)).ok);
    assert.deepEqual([await personOf(M.free), (await taskOf(pinnedAnn.id)).machine_id], [null, null], "new again, with no pin left on it");

    const sharedOf = async (id: string) => (await db.select({ s: machines.shared }).from(machines).where(eq(machines.id, id)))[0]!.s;
    for (const other of [ann, lead]) assert.equal((await shareMachine(as(other), M.free, true)).ok, false, "only an admin shares with everyone");
    assert.ok((await shareMachine(as(boss), M.free, true)).ok);
    assert.equal(await sharedOf(M.free), true);
    await db.update(tasks).set({ machine_id: M.free }).where(eq(tasks.id, pinnedBen.id));
    assert.ok((await shareMachine(as(boss), M.free, false)).ok);
    assert.deepEqual([await sharedOf(M.free), (await taskOf(pinnedBen.id)).machine_id], [false, null]);
    await assert.rejects(db.update(machines).set({ shared: true }).where(eq(machines.id, M.ann)), "a machine is never both someone's and shared");

    // Whoever can't work any more leaves no machine behind.
    const bensAgain = () => db.update(machines).set({ person: BEN, any_project: false }).where(eq(machines.id, M.ben));
    assert.ok((await saveProjectPerson(as(lead), { project: P, email: BEN, role: "viewer", canMerge: false })).ok);
    assert.equal(await personOf(M.ben), null, "made a viewer");
    await bensAgain();
    assert.ok((await removeProjectPerson(as(lead), { project: P, email: BEN })).ok);
    assert.equal(await personOf(M.ben), null, "taken off their only project");
    assert.equal(await personOf(M.ann), ANN, "and only theirs");
    assert.ok((await saveProjectPerson(as(lead), { project: P, email: BEN, role: "member", canMerge: true })).ok);
    await bensAgain();
    // With every machine someone else's, Start says why nothing happens.
    const lone = await file(ann, { backlog: true });
    const startBen = async () => {
      const outcome = await startTask(deps(ben) as never, lone.id);
      await db.update(tasks).set({ status: "backlog" }).where(eq(tasks.id, lone.id));
      return outcome.message;
    };
    await db.update(tasks).set({ assignee: BEN }).where(eq(tasks.id, lone.id));
    assert.match(await startBen(), /waiting for a runner\.$/);
    const before = await db.select({ id: machines.id, person: machines.person, shared: machines.shared }).from(machines);
    await db.update(machines).set({ person: ANN, shared: false });
    assert.match(await startBen(), /No machine can take it yet/);
    for (const { id, ...m } of before) await db.update(machines).set(m).where(eq(machines.id, id));
    // A heartbeat never touches whose it is.
    await db.insert(machines).values({ id: M.ann, name: "renamed", last_seen_at: new Date(), heartbeat: {} }).onConflictDoUpdate({ target: machines.id, set: { name: "renamed" } });
    assert.equal(await personOf(M.ann), ANN);
  }

  // --- more than one machine each, and picking which runs a task
  {
    const SECOND = `per-ann-second-${stamp}`;
    await db.insert(machines).values({ id: SECOND, name: SECOND, last_seen_at: new Date(), heartbeat: {} });
    assert.ok((await claimMachine({ db, user: async () => ann }, SECOND)).ok, "a second machine is hers beside the first");
    signInAs(ANN);
    const seen = await live.machinesQuery(await assertMachineScope());
    assert.deepEqual([M.ann, SECOND, M.shared].map((id) => seen.some((m) => m.id === id)), [true, true, true]);
    const may = async (machine: string, target: string | null) =>
      (await db.execute<{ ok: boolean }>(sql`select ${mayRun(machine, sql`${ANN}::text`, sql`${target}::text`, sql`${P}::text`)} as ok`)).rows[0]!.ok;
    assert.deepEqual([await may(M.ann, null), await may(SECOND, null), await may(M.shared, null)], [true, true, false], "either of hers takes a task that names none");
    assert.deepEqual([await may(M.ann, SECOND), await may(SECOND, SECOND), await may(M.shared, M.shared)], [false, true, true], "one that names a machine goes there alone");

    const wakes = async (id: string) => (await db.select().from(intents).where(eq(intents.job_id, jobId("board", id))).orderBy(sql`${intents.created_at} desc`).limit(1))[0]?.detail;
    const d = deps(ann) as never;
    const t = await file(ann, { backlog: true, machineId: M.ann });
    for (const pick of [M.ann, SECOND, M.shared]) {
      assert.ok((await startTask(d, t.id, pick)).ok, pick);
      assert.deepEqual([(await taskOf(t.id)).machine_id, await wakes(t.id)], [pick, pick], "Start pins it and wakes that machine");
      assert.ok((await backlogTask(d, t.id)).ok);
    }
    assert.ok((await startTask(d, t.id)).ok);
    assert.equal((await taskOf(t.id)).machine_id, M.shared, "Start alone keeps the machine it names");
    assert.ok((await backlogTask(d, t.id)).ok);
    for (const bad of [M.ben, M.free, "per-nope", "", 7]) {
      const refused = await startTask(d, t.id, bad);
      assert.equal(refused.ok, false, `picking ${bad}`);
      assert.deepEqual([(await taskOf(t.id)).machine_id, (await taskOf(t.id)).status], [M.shared, "backlog"], "and nothing changed");
    }
    assert.ok((await startTask(d, t.id, null)).ok);
    assert.equal((await taskOf(t.id)).machine_id, null, "any of hers");

    const draft = { title: "A task", description: "Do it", kind: "chore", doneWhen: "" };
    const create = (user: SessionUser, extra: object) => {
      const requestId = randomUUID();
      made.push(requestId);
      return createJob(newJob(user) as never, { ...draft, backlog: true, requestId, ...extra });
    };
    for (const [user, extra, ok] of [
      [ann, { machineId: SECOND }, true],
      [ann, { machineId: M.shared }, true],
      [ann, { machineId: M.ben }, false],
      [ann, { machineId: M.free }, false],
      [ann, { machineId: M.shared, assignee: BEN }, true],
      [ann, { machineId: SECOND, assignee: BEN }, false],
      [ann, { machineId: M.ben, assignee: BEN }, false],
      [boss, { machineId: M.ben, assignee: BEN }, false],
      [boss, { machineId: M.free }, false],
    ] as const) assert.equal((await create(user, extra)).ok, ok, `${user.email} files ${JSON.stringify(extra)}`);

    // A machine a task already names isn't a new pick, though the viewer may not see it.
    const bens = await file(boss, { backlog: true, assignee: BEN });
    await db.update(tasks).set({ machine_id: M.ben }).where(eq(tasks.id, bens.id));
    const o = deps(boss) as never;
    assert.ok((await editTask(o, bens.id, { ...draft, assignee: BEN, machineId: M.ben })).ok);
    assert.equal((await editTask(o, t.id, { ...draft, assignee: BEN, machineId: M.ben })).ok, false);
    assert.ok((await startTask(o, bens.id)).ok);
    assert.equal((await taskOf(bens.id)).machine_id, M.ben, "Start by someone else keeps the assignee's own");
    for (const assignee of [ANN, undefined]) {
      await db.update(tasks).set({ assignee: BEN, machine_id: M.ben }).where(eq(tasks.id, bens.id));
      const taken = await editTask(o, bens.id, { ...draft, assignee, machineId: M.ben });
      assert.ok(taken.ok, taken.message);
      assert.match(taken.message, assignee ? /someone else's/ : /Nobody has it/);
      assert.deepEqual([(await taskOf(bens.id)).assignee, (await taskOf(bens.id)).machine_id], [assignee ?? null, null], "taken from Ben, it leaves his machine");
    }
    // Nobody has it now, so there is no machine to pick; with an assignee a shared one stays, and leaves with them.
    assert.match((await editTask(o, bens.id, { ...draft, machineId: M.shared })).message, /an assignee before/);
    for (const assignee of [BEN, ANN, undefined]) {
      assert.ok((await editTask(o, bens.id, { ...draft, assignee, machineId: M.shared })).ok);
      assert.equal((await taskOf(bens.id)).machine_id, assignee ? M.shared : null, `a shared one with ${assignee ?? "nobody"}`);
    }

    // Ann gives Ben a task. Only Ben picks his machine, and hers never runs it, also when an older task still names it.
    const lent = await file(ann, { backlog: true, assignee: BEN });
    const b = deps(ben) as never;
    assert.match((await editTask(d, lent.id, { ...draft, assignee: BEN, machineId: SECOND })).message, /only your own tasks/);
    for (const [who, start] of [["Ann", d], ["Ben", b]] as const) {
      await db.update(tasks).set({ machine_id: SECOND }).where(eq(tasks.id, lent.id));
      assert.match((await startTask(start, lent.id)).message, /someone else's/, `${who} starts it`);
      assert.deepEqual([(await taskOf(lent.id)).machine_id, await wakes(lent.id)], [null, M.ben]);
      assert.ok((await backlogTask(b, lent.id)).ok);
    }
    assert.ok((await editTask(b, lent.id, { ...draft, machineId: M.ben })).ok);
    assert.ok((await editTask(d, lent.id, { ...draft, assignee: BEN, machineId: M.ben })).ok);
    assert.equal((await taskOf(lent.id)).machine_id, M.ben, "what Ann saves leaves his choice");
    const mayBens = async (machine: string, target: string | null) =>
      (await db.execute<{ ok: boolean }>(sql`select ${mayRun(machine, sql`${BEN}::text`, sql`${target}::text`, sql`${P}::text`)} as ok`)).rows[0]!.ok;
    assert.deepEqual([await mayBens(SECOND, SECOND), await mayBens(M.ben, SECOND), await mayBens(SECOND, null)], [true, false, false], "only what is pinned to it");
    for (const [pick, ok] of [[M.ann, false], [SECOND, false], [M.ben, true], [M.shared, true]] as const) {
      await backlogTask(b, lent.id);
      assert.equal((await startTask(b, lent.id, pick)).ok, ok, `Ben picks ${pick}`);
    }
    await backlogTask(b, lent.id);
    assert.equal((await startTask(d, lent.id, M.ben)).ok, false, "nor can Ann pick his");
    assert.equal((await startTask(d, lent.id, SECOND)).ok, false, "or hers, for a task that is Ben's");
    assert.ok((await startTask(d, lent.id, M.shared)).ok, "only a shared one");
    assert.deepEqual([(await taskOf(lent.id)).assignee, (await taskOf(lent.id)).machine_id], [BEN, M.shared]);
    await db.update(tasks).set({ status: "backlog" }).where(eq(tasks.id, t.id));
    assert.ok((await startTask(d, t.id, SECOND)).ok);
    assert.ok((await releaseMachine({ db, user: async () => ann }, SECOND)).ok);
    assert.equal((await taskOf(t.id)).machine_id, null, "releasing it takes the task off it");

    const { machineChoices } = await import("../lib/machine-choices");
    const row = (id: string, person: string | null, shared = false, project: string | null = null) => ({ id, name: id, person, shared, project, last_seen_at: new Date() });
    const fleet = [row("a1", ANN), row("a2", ANN), row("team", null, true), row("new", null)];
    const offers = (rows: typeof fleet, assignee: string | null, project: string | null = P) => {
      const { any, options } = machineChoices(rows, ANN, assignee, project);
      return [any, ...options.map((c) => `${c.id} ${c.whose ?? "-"}`)];
    };
    assert.deepEqual(offers(fleet, null), ["Any of my machines", "a1 Yours", "a2 Yours", "team Shared"]);
    assert.deepEqual(offers(fleet, ANN), offers(fleet, null));
    assert.deepEqual(offers(fleet, BEN), ["Any machine they can use", "team Shared"], "not hers for Ben's task");
    assert.deepEqual(offers(fleet.slice(2), null), ["Any shared machine", "team Shared"]);
    assert.deepEqual(offers(fleet.slice(3), null), ["Any machine", "new -"], "with none set up, every one");
    const ofProject = [row("p", null, false, P), row("new", null)];
    assert.deepEqual([offers(ofProject, null), offers(ofProject, null, Q), offers(ofProject, null, null)], [["Any shared machine", "p Shared"], ["Any machine"], ["Any machine"]], "a project's only for its own tasks");
  }

  // --- their own settings
  {
    const harness = (id: string, models: string[], enabled = true) => ({ id, driver: id, name: id, enabled, models: models.map((slug) => ({ slug, name: slug })) });
    const harnesses = [harness("claudeAgent", ["opus"]), harness("codex", ["astra"]), harness("cursor", ["composer"]), harness("off", ["x"], false)];
    const repoRow = (repo: string, over: Partial<RepoSettingsRow> = {}) => ({ repo, display_name: null, is_default: false, enabled: true, provider: null, execution: null, base_branch: null, autonomy: "off", ...over }) as RepoSettingsRow;
    const registry = [repoRow("o/a", { is_default: true }), repoRow("o/b", { provider: "codex", execution: "modal" }), repoRow("o/off", { enabled: false })];
    const mine = (user: SessionUser) => ({ db, user: async () => user, registry: async () => registry, harnesses: async () => harnesses as never });
    const settings = { harness: { provider: "claudeAgent", model: "opus", from: "settings" as const }, execution: "local" as const };
    const start = async (repo: number, who = ANN) => {
      const { defaults, problems } = launchDefaults(settings, registry[repo], await readPrefs(db, who), harnesses as never);
      return [defaults.harness.provider, defaults.harness.model, defaults.execution, problems.length];
    };
    assert.deepEqual([await start(0), await start(1)], [["claudeAgent", "opus", "local", 0], ["codex", "astra", "modal", 0]], "nothing set: the repo's and the factory's");
    assert.ok((await savePersonSettings(mine(ann), { provider: "cursor", model: "composer", execution: null })).ok);
    assert.deepEqual([await start(0), await start(1)], [["cursor", "composer", "local", 0], ["cursor", "composer", "modal", 0]], "her harness goes over both, her execution is left alone");
    assert.deepEqual(await start(1, BEN), ["codex", "astra", "modal", 0], "Ben's jobs are as they were");
    assert.ok((await savePersonRepo(mine(ann), { repo: "o/b", hidden: false, provider: "codex", execution: "local" })).ok);
    assert.deepEqual([await start(0), await start(1)], [["cursor", "composer", "local", 0], ["codex", "astra", "local", 0]], "her choice for one repo goes over her own");
    for (const bad of [{ provider: "off", model: "x", execution: null }, { provider: "codex", model: "nope", execution: null }, { provider: "codex", model: null, execution: null }, { provider: null, model: null, execution: "moon" }]) {
      assert.equal((await savePersonSettings(mine(ann), bad)).ok, false, JSON.stringify(bad));
    }
    const gone = launchDefaults(settings, registry[0], await readPrefs(db, ANN), [harnesses[0]!] as never);
    assert.deepEqual([gone.defaults.harness.provider, gone.problems.length], ["claudeAgent", 1], "a harness no runner reports is told, and the factory's applies");

    assert.equal((await savePersonDefault(mine(ann), { repo: "o/off" })).ok, false, "a disabled repo is nobody's default");
    assert.equal((await savePersonDefault(mine(ann), { repo: "o/none" })).ok, false);
    assert.equal((await savePersonRepo(mine(ann), { repo: "o/a", hidden: true, provider: null, execution: null })).ok, false, "her default can't be hidden");
    assert.ok((await savePersonDefault(mine(ann), { repo: "o/b" })).ok);
    assert.ok((await savePersonRepo(mine(ann), { repo: "o/a", hidden: true, provider: null, execution: null })).ok);
    const list = async (who: string, from = registry) => personalRegistry(from, await readPrefs(db, who)).map((r) => [r.repo, r.is_default, r.hidden]);
    assert.deepEqual(await list(ANN), [["o/a", false, true], ["o/b", true, false], ["o/off", false, false]]);
    assert.deepEqual(await list(BEN), [["o/a", true, false], ["o/b", false, false], ["o/off", false, false]], "Ben keeps the factory's");
    assert.deepEqual((await list(ANN, [registry[0]!, repoRow("o/b", { enabled: false })]))[0], ["o/a", true, false], "her default disabled: back to the factory's, shown again");
    assert.deepEqual(personalRegistry(registry, NO_PREFS).map((r) => r.is_default), [true, false, false]);
    assert.equal((await readPrefs(db, ANN)).settings?.provider, "cursor", "the default repo left her harness");
    assert.deepEqual((await readPrefs(db, BEN)).settings, null, "nothing she saved is his");
    assert.ok((await savePersonSettings(mine(ann), { email: BEN, provider: null, model: null, execution: "modal" })).ok);
    assert.equal((await readPrefs(db, BEN)).settings, null, "whose row it is never comes from the input");
    assert.deepEqual([(await readPrefs(db, ANN)).settings?.default_repo, (await readPrefs(db, ANN)).settings?.execution], ["o/b", "modal"]);
  }
} finally {
  await clean();
}

console.log("per-person regressions passed");
process.exit(0);
