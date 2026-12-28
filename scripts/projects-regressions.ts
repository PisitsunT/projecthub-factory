import "./test-guard";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq, inArray, like, or, sql } from "drizzle-orm";
import type { SessionUser } from "../lib/auth/owner";

// Which project work belongs to: the triggers of migration 0047 follow a repository through jobs,
// runs, agents and tasks, and by the same rule as the claim. And a project's machines: who shares
// them, whose jobs they run, and what becomes of a pin when someone or something leaves a project.

const ADMIN = "admin@example.com";
process.env.FACTORY_ADMIN_EMAILS = ADMIN;

const { db } = await import("../db/client");
const { agents, jobs, machines, members, projectMembers, projects, repoSettings, runs, tasks } = await import("../db/schema");
const { linearJob } = await import("./fixtures");
const { addAdmin, removeAdmin, withAccess } = await import("../lib/members");
const { setMaxJobs } = await import("../lib/machine-jobs");
const { checkMachine, checkPick, claimMachine, lacksMachine, machineFor, mayRun, releaseMachine, shareMachine, shareWithProject } = await import("../lib/machine-owner");
const { deleteProject, moveRepository, removeProjectPerson, saveProject, saveProjectPerson } = await import("../lib/projects");
const { readRegistry, writeDefaultRepo, writeRepository } = await import("../lib/repositories");
const { inScope, scoped, scopeOf } = await import("../lib/scope");
const { jobId } = await import("../lib/sources");
const { taskRepo } = await import("../lib/tasks");
const { NO_OVERRIDES } = await import("../lib/ticket-overrides");

const stamp = Date.now() % 1_000_000;
const NS = "projects-regress";
const at = (name: string) => `projects-${name}@example.com`;
const [OWNER, MEMBER, OTHER] = [at("owner"), at("member"), at("other")] as const;
const R = { a: `${NS}/app`, b: `${NS}/shop`, twin: `${NS}-two/shop`, off: `${NS}/legacy`, loose: `${NS}/loose` };
const M = { own: `${NS}-own-${stamp}`, member: `${NS}-member-${stamp}`, fresh: `${NS}-fresh-${stamp}` };
const made: string[] = [];
const [before] = await db.select({ repo: repoSettings.repo }).from(repoSettings).where(eq(repoSettings.is_default, true));
const clean = async () => {
  await db.delete(machines).where(like(machines.id, `${NS}-%`));
  await db.delete(members).where(like(members.email, "projects-%"));
  await db.delete(projects).where(like(projects.name, "Regress %"));
  await db.delete(agents).where(like(agents.session_id, `${NS}-%`));
  await db.delete(runs).where(like(runs.session_id, `${NS}-%`));
  await db.delete(jobs).where(or(like(jobs.external_id, `${NS}-%`), like(jobs.repo, `${NS}%`)));
  if (made.length > 0) await db.delete(tasks).where(inArray(tasks.id, made));
  await db.delete(repoSettings).where(like(repoSettings.repo, `${NS}%`));
};
await clean();

const as = (user: SessionUser | null) => ({ db, user: async () => user });
const admin: SessionUser = { email: ADMIN, emailVerified: true };
const who = async (email: string) => (await withAccess(db, { email, emailVerified: true }))!;
const ok = async (outcome: Promise<{ ok: boolean; message?: string }>) => {
  const said = await outcome;
  assert.ok(said.ok, said.message);
};
const idOf = async (name: string) => (await db.select().from(projects).where(eq(projects.name, name)))[0]!.id;

try {
  await db.update(repoSettings).set({ is_default: false }).where(eq(repoSettings.is_default, true));
  const row = (repo: string, over: object = {}) => ({ repo, updated_at: new Date(), updated_by: "test", ...over });
  await db.insert(repoSettings).values([row(R.a, { display_name: "Main app", is_default: true }), row(R.b), row(R.twin, { display_name: "Shop two" }), row(R.off, { enabled: false }), row(R.loose)]);
  await ok(saveProject(as(admin), { id: null, name: "Regress A", repos: [R.a, R.off] }));
  await ok(saveProject(as(admin), { id: null, name: "Regress B", repos: [R.b, R.twin] }));
  const [A, B] = [await idOf("Regress A"), await idOf("Regress B")];
  const put = (project: string, email: string, role: string) => ok(saveProjectPerson(as(admin), { project, email, role, canMerge: false }));

  // --- a task is of the project of the repository the claim would route it to
  const file = async (asked: string[], over: object = {}) => {
    const id = randomUUID();
    made.push(id);
    await db.insert(tasks).values({ id, title: "T", description: "", status: "backlog", overrides: { ...NO_OVERRIDES, repository: asked }, created_by: MEMBER, ...over });
    return id;
  };
  const taskProject = async (id: string) => (await db.select().from(tasks).where(eq(tasks.id, id)))[0]!.project;
  const labels = [[], ["Main app"], ["MAIN APP"], ["app"], [R.a], ["shop"], ["Shop two"], [R.twin], [R.twin.toUpperCase()], ["legacy"], [R.off], ["loose"], ["nothing"], ["app", "shop"], [""], ["shop "]];
  const filed = await Promise.all(labels.map((asked) => file(asked)));
  const agree = async (when: string) => {
    const registry = await readRegistry(db);
    for (const [i, asked] of labels.entries()) {
      const repo = taskRepo({ overrides: { ...NO_OVERRIDES, repository: asked } }, registry);
      assert.equal(await taskProject(filed[i]!), registry.find((r) => r.repo === repo)?.project_id ?? null, `${when}: ${JSON.stringify(asked)} goes to ${repo}`);
    }
  };
  await agree("filed");
  assert.deepEqual([await taskProject(filed[0]!), await taskProject(filed[5]!), await taskProject(filed[11]!)], [A, B, null]);
  await db.update(tasks).set({ overrides: { ...NO_OVERRIDES, repository: ["shop"] } }).where(eq(tasks.id, filed[0]!));
  assert.equal(await taskProject(filed[0]!), B, "a task sent to another repository goes to its project");
  await db.update(tasks).set({ overrides: { ...NO_OVERRIDES, repository: [] } }).where(eq(tasks.id, filed[0]!));

  // Whatever changes where a name leads moves the tasks that say it.
  const choice = (repo: string, displayName: string, enabled = true) => ({ repo, displayName, enabled, provider: null, execution: null, autonomy: "off" as const, requireBugbot: true, baseBranch: null });
  await writeRepository(db, choice(R.twin, "legacy"), ADMIN, new Date());
  await agree("renamed over a disabled one");
  await writeRepository(db, choice(R.b, "app"), ADMIN, new Date());
  await agree("renamed to another's name part");
  await writeRepository(db, choice(R.b, "shop", false), ADMIN, new Date());
  await agree("disabled");
  await writeRepository(db, choice(R.b, "shop"), ADMIN, new Date());
  await writeRepository(db, choice(R.twin, "shop two"), ADMIN, new Date());
  await writeDefaultRepo(db, R.loose, ADMIN, new Date());
  await agree("another default");
  assert.equal(await taskProject(filed[0]!), null, "the new default is in no project");
  await db.update(repoSettings).set({ is_default: false }).where(eq(repoSettings.repo, R.loose));
  await agree("no default");
  await writeDefaultRepo(db, R.a, ADMIN, new Date());
  await agree("the first default again");

  // --- jobs, runs, agents and a job's task move with the repository
  const boardTask = await file(["app"]);
  const key = `PRJ-${stamp}`;
  const board = jobId("board", boardTask);
  await db.insert(jobs).values({ ...linearJob("x", key, { repo: R.a }), id: board, source: "board", external_id: boardTask, writeback: { kind: "board", taskId: boardTask } as never, source_state: { announced: true, overrides: NO_OVERRIDES } as never });
  const session = `${NS}-run-${stamp}`;
  await db.insert(runs).values({ session_id: session, job_key: key, started_at: new Date(), last_event_at: new Date() });
  await db.insert(agents).values({ tool_use_id: `${NS}-agent-${stamp}`, session_id: session, started_at: new Date() });
  const all = async () => [
    (await db.select().from(jobs).where(eq(jobs.id, board)))[0]!.project,
    (await db.select().from(runs).where(eq(runs.session_id, session)))[0]!.project,
    (await db.select().from(agents).where(eq(agents.session_id, session)))[0]!.project,
    await taskProject(boardTask),
  ];
  assert.deepEqual(await all(), [A, A, A, A]);
  await ok(saveProject(as(admin), { id: B, name: "Regress B", repos: [R.a, R.b, R.twin] }));
  assert.deepEqual(await all(), [B, B, B, B], "taken by another project, with everything that ran there");
  await agree("the default repository in another project");
  await writeRepository(db, choice(R.a, "Renamed"), ADMIN, new Date());
  assert.deepEqual(await all(), [B, B, B, B], "a task with a job stays with it, whatever its label leads to now");
  await db.update(jobs).set({ repo: R.loose }).where(eq(jobs.id, board));
  assert.deepEqual(await all(), [null, null, null, null], "and follows the job to another repository");
  await db.update(jobs).set({ repo: R.a }).where(eq(jobs.id, board));
  await ok(saveProject(as(admin), { id: A, name: "Regress A", repos: [R.a, R.off] }));
  assert.deepEqual(await all(), [A, A, A, A]);

  // --- one repository moves by itself, with its work, and a rename moves none
  const inProjects = async () => Object.fromEntries((await readRegistry(db)).filter((r) => r.repo.startsWith(NS)).map((r) => [r.repo, r.project_id]));
  const placed = { [R.a]: A, [R.off]: A, [R.b]: B, [R.twin]: B, [R.loose]: null };
  assert.deepEqual(await inProjects(), placed);
  await ok(moveRepository(as(admin), { repo: R.a, from: A, to: B }));
  assert.deepEqual([await inProjects(), await all()], [{ ...placed, [R.a]: B }, [B, B, B, B]], "only the one named, with everything that ran there");
  assert.deepEqual(await moveRepository(as(admin), { repo: R.a, from: A, to: null }), { ok: false, message: `${R.a} was moved in the meantime. Check where it is now.` }, "a page from before the move can't undo it");
  await ok(saveProject(as(admin), { id: A, name: "Regress A" }));
  assert.deepEqual(await inProjects(), { ...placed, [R.a]: B }, "a rename leaves the repositories");
  await ok(moveRepository(as(admin), { repo: R.a, from: B, to: null }));
  assert.deepEqual(await all(), [null, null, null, null], "out of its project");
  for (const [input, message] of [
    [{ repo: R.a, from: null, to: "gone" }, "This project is gone. Reload the page."],
    [{ repo: `${NS}/missing`, from: null, to: A }, `${NS}/missing is not a registered repository.`],
  ] as const) assert.deepEqual(await moveRepository(as(admin), input), { ok: false, message });
  await ok(moveRepository(as(admin), { repo: R.a, from: null, to: A }));
  assert.deepEqual([await inProjects(), await all()], [placed, [A, A, A, A]]);

  // --- the same row is in and out of reach in the query and by itself
  await put(A, OWNER, "owner");
  await put(B, OWNER, "member");
  await put(A, MEMBER, "member");
  await put(B, OTHER, "member");
  const [owner, member, other] = [await who(OWNER), await who(MEMBER), await who(OTHER)];
  const mine = made.length;
  await file(["shop"], { assignee: OWNER });
  await file(["shop"], { created_by: "github:someone" });
  await file(["shop"], { created_by: OTHER });
  await file(["loose"], { created_by: OWNER, assignee: OWNER });
  assert.equal(made.length, mine + 4);
  const rows = await db.select().from(tasks).where(inArray(tasks.id, made));
  for (const user of [admin, owner, member, other, await who("stranger@example.com")]) {
    const scope = scopeOf(user);
    if (!scope) {
      assert.equal(user.email, "stranger@example.com");
      continue;
    }
    const whose = { person: tasks.assignee, created_by: tasks.created_by, project: tasks.project };
    const found = await db.select({ id: tasks.id }).from(tasks).where(scoped(scope, whose));
    const reached = rows.filter((t) => inScope(scope, { person: t.assignee, created_by: t.created_by, project: t.project })).map((t) => t.id);
    assert.deepEqual(made.filter((id) => found.some((f) => f.id === id)).sort(), reached.sort(), `${user.email} finds what they reach`);
    assert.ok(user === admin ? reached.length === made.length : reached.length > 0 && reached.length < made.length, user.email);
  }
  assert.equal((await db.select({ id: tasks.id }).from(tasks).where(scoped({ person: MEMBER, all: [], own: [] }, { person: tasks.assignee, created_by: tasks.created_by, project: tasks.project }))).length, 0, "a scope of no project finds nothing");

  // --- machines of a project
  for (const id of Object.values(M)) await db.insert(machines).values({ id, name: id, last_seen_at: new Date(), heartbeat: {} });
  const machine = async (id: string) => {
    const [m] = await db.select().from(machines).where(eq(machines.id, id));
    return [m!.person, m!.shared, m!.project, m!.any_project];
  };
  const may = async (id: string, person: string | null, project: string | null, target: string | null = null) =>
    (await db.execute<{ ok: boolean }>(sql`select ${mayRun(id, sql`${person}::text`, sql`${target}::text`, sql`${project}::text`)} as ok`)).rows[0]!.ok;
  await ok(claimMachine(as(owner), M.own));
  await ok(claimMachine(as(member), M.member));
  assert.deepEqual([await machine(M.own), await machine(M.member)], [[OWNER, false, null, false], [MEMBER, false, null, false]]);
  assert.deepEqual([await may(M.member, MEMBER, A), await may(M.member, MEMBER, B), await may(M.member, null, A), await may(M.member, null, B), await may(M.member, null, null)], [true, false, true, false, false], "a member's runs only their projects' work");
  assert.deepEqual([await may(M.own, OWNER, A), await may(M.own, OWNER, B), await may(M.own, OWNER, null)], [true, true, false]);

  // --- how many jobs at once: whoever manages the machine says
  const limit = async (id: string) => (await db.select({ max: machines.max_jobs }).from(machines).where(eq(machines.id, id)))[0]!.max;
  const maySet = async (id: string) => {
    const said: boolean[] = [];
    for (const user of [admin, owner, member, other, null]) said.push((await setMaxJobs(as(user), id, 3)).ok);
    return said;
  };
  assert.deepEqual(await maySet(M.own), [false, true, false, false, false], "their own: its person alone");
  assert.deepEqual(await maySet(M.member), [false, false, true, false, false]);
  assert.deepEqual(await maySet(M.fresh), [true, false, false, false, false], "a new one: an admin");
  await db.update(machines).set({ shared: true }).where(eq(machines.id, M.fresh));
  assert.deepEqual(await maySet(M.fresh), [true, false, false, false, false], "one shared with everyone: an admin");
  await db.update(machines).set({ shared: false }).where(eq(machines.id, M.fresh));
  for (const max of [0, 21, -1, 2.5, NaN, "7" as unknown as number]) assert.equal((await setMaxJobs(as(owner), M.own, max)).ok, false, `${max} is refused`);
  assert.equal(await limit(M.own), 3, "and changes nothing");
  assert.deepEqual(await setMaxJobs(as(owner), M.own, 1), { ok: true, message: `${M.own} runs up to 1 job at once.` });
  await ok(shareWithProject(as(owner), M.own, A));
  assert.equal(await limit(M.own), 1, "sharing it keeps the number");
  assert.deepEqual(await maySet(M.own), [true, true, false, false, false], "one shared with a project: its owners and an admin");
  await ok(shareWithProject(as(owner), M.own, null));

  assert.equal((await shareWithProject(as(member), M.member, A)).ok, false, "a member shares nothing");
  assert.equal((await shareWithProject(as(owner), M.own, B)).ok, false, "nor an owner with a project they are a member of");
  assert.equal((await shareWithProject(as(owner), M.member, A)).ok, false, "nor someone else's machine");
  assert.equal((await shareWithProject(as(owner), M.fresh, A)).ok, false, "nor a new one");
  await ok(shareWithProject(as(owner), M.own, A));
  assert.deepEqual(await machine(M.own), [null, false, A, true]);
  assert.deepEqual([await may(M.own, OWNER, A), await may(M.own, OTHER, A), await may(M.own, MEMBER, A), await may(M.own, null, A), await may(M.own, OTHER, B), await may(M.own, null, B)], [true, true, false, true, false, false], "it runs that project's jobs of everyone without a machine there");
  assert.deepEqual([await machineFor(db, OWNER, A), await machineFor(db, OTHER, B)], [M.own, null]);
  assert.deepEqual([await lacksMachine(db, OTHER, A), await lacksMachine(db, OTHER, B)], [false, true]);
  assert.equal(await checkPick(db, M.own, OTHER, OTHER, A), M.own);
  assert.equal(await checkPick(db, M.own, OTHER, MEMBER, A), M.own, "whoever has the task");
  await assert.rejects(checkPick(db, M.own, OTHER, null, A), /an assignee before/);
  await assert.rejects(checkPick(db, M.own, OTHER, OTHER, B), /shared with another project/);
  assert.deepEqual([await checkMachine(db, M.own, A), await checkMachine(db, M.own, B)], [M.own, null], "a task moved to another project leaves it");
  for (const user of [owner, member, admin]) assert.equal((await claimMachine(as(user), M.own)).ok, false, "nobody takes it");
  assert.equal((await releaseMachine(as(owner), M.own)).ok, false);
  assert.equal((await shareMachine(as(admin), M.own, true)).ok, false, "nor shares it with everyone as it is");
  await assert.rejects(db.update(machines).set({ shared: true }).where(eq(machines.id, M.own)), "a machine is never shared both ways");

  const pinned = async (id: string) => (await db.select().from(tasks).where(eq(tasks.id, id)))[0]!.machine_id;
  const pin = (id: string, to: string) => db.update(tasks).set({ machine_id: to }).where(eq(tasks.id, id));
  const inA = await file(["Renamed"], { assignee: MEMBER });
  assert.equal(await taskProject(inA), A);
  await pin(inA, M.own);
  assert.equal((await shareWithProject(as(member), M.own, null)).ok, false);
  await ok(shareWithProject(as(owner), M.own, null));
  assert.deepEqual([await machine(M.own), await pinned(inA)], [[OWNER, false, null, false], null], "taken back, it is its owner's again and nobody else waits for it");

  // A repository that leaves a project leaves its machines too.
  await ok(shareWithProject(as(owner), M.own, A));
  await pin(inA, M.own);
  await ok(saveProject(as(admin), { id: B, name: "Regress B", repos: [R.a, R.b, R.twin] }));
  assert.deepEqual([await taskProject(inA), await pinned(inA)], [B, null]);
  await ok(saveProject(as(admin), { id: A, name: "Regress A", repos: [R.a, R.off] }));

  // Whoever else runs the project ends the sharing, but the machine isn't theirs for it.
  await ok(shareWithProject(as(admin), M.fresh, A));
  await ok(shareWithProject(as(owner), M.fresh, null));
  assert.deepEqual(await machine(M.fresh), [null, false, null, true], "one an admin shared is new again, not the owner's");
  await ok(shareWithProject(as(admin), M.own, null));
  assert.deepEqual(await machine(M.own), [null, false, null, true], "nor an admin's when it was an owner's");
  await ok(claimMachine(as(owner), M.own));
  await ok(shareWithProject(as(owner), M.own, A));
  await ok(claimMachine(as(admin), M.fresh));
  await ok(shareWithProject(as(admin), M.fresh, A));
  await ok(shareWithProject(as(admin), M.fresh, null));
  assert.deepEqual(await machine(M.fresh), [admin.email, false, null, true], "an admin's own is theirs again");
  await ok(releaseMachine(as(admin), M.fresh));

  // An admin shares a new one; deleted with the project, it is new again.
  await ok(shareWithProject(as(admin), M.fresh, B));
  assert.deepEqual(await machine(M.fresh), [null, false, B, true]);
  await pin(inA, M.own);
  const inB = await file(["shop"], { assignee: OTHER });
  await pin(inB, M.fresh);
  await ok(deleteProject(as(admin), A));
  assert.deepEqual([await machine(M.own), await machine(M.fresh)], [[null, false, null, true], [null, false, B, true]]);
  assert.deepEqual([await pinned(inA), await pinned(inB)], [null, M.fresh]);
  assert.deepEqual(await all(), [null, null, null, null], "its work is in no project");
  assert.deepEqual((await db.select().from(repoSettings).where(eq(repoSettings.repo, R.a)))[0]!.project_id, null);
  assert.deepEqual(await machine(M.member), [null, false, null, true], "and a member of nothing else has no machine");
  assert.equal((await db.select().from(projectMembers).where(eq(projectMembers.project_id, A))).length, 0);

  // --- someone who loses a project or stops being an admin keeps their machine for what is left
  await ok(saveProject(as(admin), { id: null, name: "Regress C", repos: [R.a] }));
  const C = await idOf("Regress C");
  await put(C, MEMBER, "member");
  await put(B, MEMBER, "member");
  await ok(claimMachine(as(await who(MEMBER)), M.member));
  const [toB, toC] = [await file(["shop"], { assignee: MEMBER }), await file(["Renamed"], { assignee: MEMBER })];
  for (const id of [toB, toC]) await pin(id, M.member);
  await ok(removeProjectPerson(as(admin), { project: B, email: MEMBER }));
  assert.deepEqual([await machine(M.member), await pinned(toB), await pinned(toC)], [[MEMBER, false, null, false], null, M.member]);
  assert.deepEqual([await may(M.member, MEMBER, B), await may(M.member, MEMBER, C)], [false, true]);
  await ok(addAdmin(as(admin), MEMBER));
  assert.deepEqual([(await machine(M.member))[3], await may(M.member, MEMBER, B), await may(M.member, MEMBER, null)], [true, true, true], "an admin's runs their work anywhere");
  await pin(toB, M.member);
  await ok(removeAdmin(as(admin), MEMBER));
  assert.deepEqual([await machine(M.member), await pinned(toB), await pinned(toC)], [[MEMBER, false, null, false], null, M.member]);
} finally {
  await clean();
  if (before) await db.update(repoSettings).set({ is_default: true }).where(eq(repoSettings.repo, before.repo));
}

console.log("projects regressions passed");
process.exit(0);
