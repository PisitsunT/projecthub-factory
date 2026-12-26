import "./test-guard";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq, inArray, like } from "drizzle-orm";
import type { SessionUser } from "../lib/auth/owner";
import type { Capability, ProjectCapability, ProjectRole } from "../lib/auth/roles";

// Who may do what: every action the panel offers, tried by each kind of person, in a project they
// own, in one they are only on and in none, and the actions that change who they are. An action is
// allowed when it isn't refused for who asks, whatever else it answers.

const ADMIN = "admin@example.com";
process.env.FACTORY_ADMIN_EMAILS = ADMIN;

const { db } = await import("../db/client");
const { intents, jobs, members, projectMembers, projects, repoSettings, taskComments, tasks } = await import("../db/schema");
const { linearJob } = await import("./fixtures");
const { archiveJobs, unarchiveJobs } = await import("../lib/archive-actions");
const { can, canIn } = await import("../lib/auth/owner");
const { REFUSED } = await import("../lib/auth/roles");
const inbox = await import("../lib/inbox-actions");
const { claimMachine, releaseMachine, shareMachine, shareWithProject } = await import("../lib/machine-owner");
const { savePersonDefault, savePersonRepo, savePersonSettings } = await import("../lib/person-settings");
const { addAdmin, peopleFor, readAdmins, removeAdmin, withAccess } = await import("../lib/members");
const { createJob, uploadJobImage } = await import("../lib/new-job");
const { saveNotifications } = await import("../lib/notifications");
const { inProject } = await import("../lib/people");
const { deleteProject, moveRepository, personInputSchema, projectNames, readProjects, registryFor, removeProjectPerson, saveProject, saveProjectPerson } = await import("../lib/projects");
const { readTeam, removePerson } = await import("../lib/team");
const { addRepository, listAddable, rebuildRepoImage, removeRepoSecret, retryOnboarding, saveRepoSecrets } = await import("../lib/repo-onboarding");
const { makeDefaultRepo, readRegistry, saveRepository } = await import("../lib/repositories");
const { saveSettings } = await import("../lib/settings");
const { jobId, SOURCES } = await import("../lib/sources");
const { requestPairing } = await import("../lib/t3-pairing");
const { backlogTask, cancelTask, editTask, finishTask, startTask } = await import("../lib/task-actions");
const { NO_OVERRIDES } = await import("../lib/ticket-overrides");

const at = (name: string) => `roles-${name}@example.com`;
const ADDED = at("added");
const OWNER = at("owner");
const MERGER = at("merger");
const MEMBER = at("member");
const VIEWER = at("viewer");
const OTHER = at("other");
/** The repository of each project, and one that is in none. */
const REPOS = { a: "roles/a", b: "roles/b", none: "roles/none" } as const;
const PLACES = ["a", "b", "none"] as const;
type Place = (typeof PLACES)[number];

const made: string[] = [];
const clean = async () => {
  await db.delete(members).where(like(members.email, "roles-%"));
  await db.delete(projects).where(like(projects.name, "Roles %"));
  await db.delete(repoSettings).where(like(repoSettings.repo, "roles/%"));
  await db.delete(intents).where(like(intents.job_id, "%:roles-regress-%"));
  await db.delete(jobs).where(like(jobs.external_id, "roles-regress-%"));
  if (made.length === 0) return;
  await db.delete(intents).where(inArray(intents.job_id, made.map((id) => jobId("board", id))));
  await db.delete(taskComments).where(inArray(taskComments.task_id, made));
  await db.delete(tasks).where(inArray(tasks.id, made));
};
await clean();

const session = (email: string, emailVerified = true) => ({ email, emailVerified });
const team = (user: SessionUser | null) => ({ db, user: async () => user });
const who = async (email: string, verified = true) => withAccess(db, session(email, verified));
const admin = session(ADMIN);
const ok = async (outcome: Promise<{ ok: boolean; message?: string }>) => {
  const said = await outcome;
  assert.ok(said.ok, said.message);
  return said.message;
};

try {
  // --- an admin makes the projects and says who owns them
  await db.insert(repoSettings).values(Object.values(REPOS).map((repo) => ({ repo, display_name: repo, updated_at: new Date(), updated_by: "test" })));
  assert.equal(await ok(saveProject(team(admin), { id: null, name: " Roles A ", repos: [REPOS.a] })), "Saved Roles A.");
  await ok(saveProject(team(admin), { id: null, name: "Roles B", repos: [REPOS.b, REPOS.b] }));
  const idOf = async (name: string) => (await db.select().from(projects).where(eq(projects.name, name)))[0]!.id;
  const [A, B] = [await idOf("Roles A"), await idOf("Roles B")];
  const NOWHERE = "roles-regress-none";
  const place = { a: A, b: B, none: NOWHERE } as const;
  for (const [input, message] of [
    [{ id: null, name: "roles a", repos: [] }, "Another project is already named roles a."],
    [{ id: NOWHERE, name: "Roles C", repos: [] }, "This project is gone. Reload the page."],
    [{ id: null, name: "Roles C", repos: ["roles/missing"] }, "roles/missing is not a registered repository."],
    [{ id: null, name: " ", repos: [] }, "Give the project a name."],
  ] as const) assert.deepEqual(await saveProject(team(admin), input), { ok: false, message });

  const put = (by: SessionUser | null, project: string, email: string, role: string, canMerge = false) => saveProjectPerson(team(by), { project, email, role, canMerge });
  const saved = async (project: string, email: string) => (await db.select().from(projectMembers).where(and(eq(projectMembers.project_id, project), eq(projectMembers.email, email))))[0];
  assert.equal(await ok(put(admin, A, " Roles-Owner@Example.com ", "owner")), `${OWNER} is an owner of Roles A.`, "an address is kept in lower case");
  await ok(put(admin, B, OWNER, "member"));
  await ok(put(admin, B, OTHER, "owner"));
  assert.equal(personInputSchema.safeParse({ project: A, email: MEMBER, role: "member" }).success, false, "the switch is always said");
  assert.equal((await put(admin, A, "nope", "member")).ok, false, "an address is needed");
  assert.equal((await put(admin, A, MEMBER, "admin")).ok, false, "a project has no admins");
  assert.equal((await put(admin, NOWHERE, MEMBER, "member")).ok, false);

  // --- an owner fills the project, and reaches no owner and no other project
  const owner = await who(OWNER);
  await ok(put(owner, A, MERGER, "member", true));
  await ok(put(owner, A, MEMBER, "member"));
  await ok(put(owner, A, VIEWER, "viewer", true));
  assert.deepEqual([(await saved(A, MERGER))!.can_merge, (await saved(A, MEMBER))!.can_merge, (await saved(A, VIEWER))!.can_merge], [true, false, false], "a viewer never merges");
  assert.equal((await saved(A, MERGER))!.updated_by, OWNER);
  const second = at("second");
  await ok(put(admin, A, second, "owner"));
  const owners = { ok: false, message: "Only an admin can add, change or remove an owner of a project." };
  assert.deepEqual(await put(owner, A, MEMBER, "owner"), owners, "an owner makes no owner");
  for (const email of [second, OWNER]) {
    assert.deepEqual(await put(owner, A, email, "viewer"), owners, "nor less of one, themselves included");
    assert.deepEqual(await removeProjectPerson(team(owner), { project: A, email }), owners);
    assert.equal((await saved(A, email))!.role, "owner");
  }
  const theirs = { ok: false, message: "Only an admin or an owner of the project can change who is on it." };
  assert.deepEqual(await put(owner, B, MEMBER, "viewer"), theirs, "where they are a member they add nobody");
  assert.deepEqual(await put(owner, B, OWNER, "owner"), theirs, "nor raise themselves");
  assert.deepEqual(await removeProjectPerson(team(owner), { project: B, email: OTHER }), theirs);
  assert.deepEqual(await removeProjectPerson(team(owner), { project: B, email: OWNER }), theirs);
  await ok(removeProjectPerson(team(admin), { project: A, email: second }));

  // --- admins: any number, by an admin alone, and those set at deployment stay
  assert.equal(await ok(addAdmin(team(admin), " Roles-Added@Example.com ")), `${ADDED} is an admin.`);
  await ok(put(admin, A, ADDED, "viewer"));
  assert.deepEqual((await readAdmins(db)).map((m) => m.email).filter((e) => e.startsWith("roles-")), [ADDED]);
  const added = await who(ADDED);
  const third = at("third");
  await ok(addAdmin(team(added), third));
  assert.deepEqual([can(await who(third), "admin"), canIn(await who(third), "manage", null)], [true, true]);
  await ok(removeAdmin(team(added), third));
  assert.equal(can(await who(third), "view"), false, "no admin any more and on no project: out");
  for (const outcome of [await addAdmin(team(added), ADMIN), await removeAdmin(team(added), "Admin@Example.com")]) assert.match((outcome as { message: string }).message, /set where the panel is deployed/);
  assert.equal((await removeAdmin(team(admin), MEMBER)).ok, false, "a member is no admin to remove");
  assert.equal((await saved(A, MEMBER))!.role, "member", "and keeps their project");

  // --- who a session is
  const nothing = { all: [], a: [], b: [], none: [] };
  const everything = { all: ["view", "work", "lead", "admin"], a: ["work", "merge", "manage"], b: ["work", "merge", "manage"], none: ["work", "merge", "manage"] } as const;
  type May = { all: readonly Capability[] } & Record<Place, readonly ProjectCapability[]>;
  const forged = { admin: true, projects: [{ id: A, name: "Roles A", role: "owner" as ProjectRole, canMerge: true }] };
  const people: Record<string, { user: SessionUser | null; may: May }> = {
    anonymous: { user: await withAccess(db, null), may: nothing },
    stranger: { user: await who("stranger@example.com"), may: nothing },
    "forged session": { user: await withAccess(db, { ...session("stranger@example.com"), access: forged, role: "admin" } as SessionUser), may: nothing },
    "unverified admin": { user: await who(ADMIN, false), may: nothing },
    "unverified added admin": { user: await who(ADDED, false), may: nothing },
    "unverified owner": { user: await who(OWNER, false), may: nothing },
    viewer: { user: await who(VIEWER), may: { ...nothing, all: ["view"] } },
    "forged viewer": { user: await withAccess(db, { ...session(VIEWER), access: forged } as SessionUser), may: { ...nothing, all: ["view"] } },
    member: { user: await who(MEMBER), may: { ...nothing, all: ["view", "work"], a: ["work"] } },
    "member who may merge": { user: await who("ROLES-merger@example.com"), may: { ...nothing, all: ["view", "work"], a: ["work", "merge"] } },
    "owner of A, member of B": { user: await who(OWNER), may: { ...nothing, all: ["view", "work", "lead"], a: ["work", "merge", "manage"], b: ["work"] } },
    "admin who only views A": { user: added, may: everything },
    admin: { user: await who(ADMIN), may: everything },
  };
  for (const [name, { user, may }] of Object.entries(people)) {
    for (const capability of ["view", "work", "lead", "admin"] as const) assert.equal(can(user, capability), may.all.includes(capability), `${name}: ${capability}`);
    for (const p of PLACES) for (const capability of ["work", "merge", "manage"] as const) assert.equal(canIn(user, capability, p === "none" ? null : place[p]), may[p].includes(capability), `${name}: ${capability} in ${p}`);
    assert.equal(canIn(user, "work", NOWHERE), may === everything, `${name}: a project that isn't there`);
  }
  assert.equal(can({ ...session(MERGER, false), access: forged }, "view"), false, "access counts for nothing before the email is verified");

  // --- every action, by every one of them, in every place
  const key = `ROLES-${Date.now() % 1_000_000}`;
  const job = Object.fromEntries(PLACES.map((p) => [p, jobId("linear", `roles-regress-${p}`)])) as Record<Place, ReturnType<typeof jobId>>;
  const task = Object.fromEntries(PLACES.map((p) => [p, randomUUID()])) as Record<Place, string>;
  made.push(...Object.values(task));
  // From GitHub issues, so everyone on the project sees them and only the role decides.
  const github = "github:reporter";
  for (const p of PLACES) {
    await db.insert(jobs).values(linearJob(`roles-regress-${p}`, `${key}-${p.toUpperCase()}`, { repo: REPOS[p], created_by: github, stage: "pr", pr_url: "https://github.com/o/r/pull/1", stage_at: new Date() }));
    await db.insert(tasks).values({ id: task[p], title: "A task", description: "Do it", kind: "chore", status: "backlog", overrides: { ...NO_OVERRIDES, repository: [REPOS[p]] }, created_by: github });
  }
  const projectOf = async (p: Place) => [(await db.select().from(jobs).where(eq(jobs.id, job[p])))[0]!.project, (await db.select().from(tasks).where(eq(tasks.id, task[p])))[0]!.project];
  assert.deepEqual(await Promise.all(PLACES.map(projectOf)), [[A, A], [B, B], [null, null]], "a job and a task are of their repository's project");

  const draft = { title: "Show the count", description: "On the button.", kind: "docs" as const, doneWhen: "" };
  const filed: string[] = [];
  const answers: unknown[] = [];
  type User = SessionUser | null;
  type Answer = { ok?: boolean; message?: string; status?: unknown } | null;
  const REFUSAL = /^(You can only view this|You can't merge pull requests here|Only an admin|No job |No such request|The task changed since|\S+ is not an enabled repository)/;
  const registry = await readRegistry(db);
  const newJob = (user: User) => ({
    user: async () => user,
    file: async (_: unknown, by: string) => (filed.push(by), { key: "TASK-0", url: "u" }),
    harnesses: async () => null,
    registry: async (asker: SessionUser | null | undefined) => registryFor(asker, registry, "work"),
    people: async (asker: SessionUser | null | undefined, project: string | null) => inProject(await peopleFor(db, asker), project),
  });
  const inboxDeps = (user: User) => ({ ...team(user), reply: async (...said: unknown[]) => void answers.push(said), newJob: newJob(user) });
  const taskDeps = (user: User) => ({ ...team(user), newJob: newJob(user) });
  const mine = (user: User) => ({ ...team(user), registry: async () => [], harnesses: async () => null });
  const repoDeps = (user: User) => ({
    ...team(user),
    registry: async () => registry,
    harnesses: async () => null,
    branchExists: async () => true,
    save: async () => undefined,
    request: async () => undefined,
    modalConfigured: () => false,
    upsert: async () => undefined,
    recordNames: async () => undefined,
    installable: async () => ({ repos: [], manageUrl: "u" }),
    create: async () => undefined,
    syncLabels: async () => ({ created: [], problems: [] }),
  });

  const anywhere: [Capability, string, (user: User) => Promise<unknown>][] = [
    ["work", "add an image", (u) => uploadJobImage({ user: async () => u, upload: async () => "![x](y)" }, new File(["x"], "x.png", { type: "image/png" }))],
    ["work", "claim a machine", (u) => claimMachine(team(u), NOWHERE)],
    ["work", "release a machine", (u) => releaseMachine(team(u), NOWHERE)],
    ["work", "change their own settings", (u) => savePersonSettings(mine(u), {})],
    ["work", "change a repository for themselves", (u) => savePersonRepo(mine(u), {})],
    ["work", "pick their own default repository", (u) => savePersonDefault(mine(u), {})],
    ["lead", "list the repositories to add", (u) => listAddable(repoDeps(u) as never)],
    ["lead", "add a repository", (u) => addRepository(repoDeps(u) as never, {})],
    ["admin", "share a machine with everyone", (u) => shareMachine(team(u), NOWHERE, true)],
    ["admin", "change settings", (u) => saveSettings(team(u) as never, {})],
    ["admin", "pick the factory's default repository", (u) => makeDefaultRepo(team(u) as never, {})],
    ["admin", "change notifications", (u) => saveNotifications(team(u) as never, {})],
    ["admin", "open a sandbox's T3", (u) => requestPairing(team(u) as never, jobId("linear", NOWHERE))],
    ["admin", "create a project", (u) => saveProject(team(u), { id: null, name: "", repos: [] })],
    ["admin", "add an admin", (u) => addAdmin(team(u), "nope")],
    ["admin", "remove an admin", (u) => removeAdmin(team(u), at("nobody"))],
    ["admin", "remove someone from the team", (u) => removePerson(team(u), at("nobody"))],
  ];
  // A task is put back as it was before each, since those who may do it change it.
  const onTask = (status: "backlog" | "ready", run: (user: User, p: Place) => Promise<unknown>) => async (user: User, p: Place) => {
    await db.update(tasks).set({ status, assignee: null }).where(eq(tasks.id, task[p]));
    return run(user, p);
  };
  const repoInput = (p: Place) => ({ repo: REPOS[p], displayName: REPOS[p], enabled: true, provider: null, execution: null, autonomy: "off", requireBugbot: true, baseBranch: "" });
  const inPlace: [ProjectCapability | "admin", string, (user: User, p: Place) => Promise<unknown>][] = [
    ["work", "file a task", (u, p) => createJob(newJob(u), { ...draft, repo: REPOS[p], requestId: randomUUID() })],
    ["work", "start a task", onTask("backlog", (u, p) => startTask(taskDeps(u), task[p]))],
    ["work", "move a task back", onTask("ready", (u, p) => backlogTask(taskDeps(u), task[p]))],
    ["work", "cancel a task", onTask("backlog", (u, p) => cancelTask(taskDeps(u), task[p]))],
    ["work", "mark a task done", onTask("backlog", (u, p) => finishTask(taskDeps(u), task[p]))],
    ["work", "edit a task", onTask("backlog", (u, p) => editTask(taskDeps(u), task[p], { ...draft, repo: REPOS[p] }))],
    ["work", "answer", (u, p) => inbox.answerQuestion(inboxDeps(u), job[p], randomUUID(), "yes")],
    ["work", "file a follow-up", (u, p) => inbox.fileFollowUp(inboxDeps(u), job[p], randomUUID(), "Fix the check that failed")],
    ["work", "retry", (u, p) => inbox.retryFailed(inboxDeps(u), job[p], randomUUID(), "")],
    ["work", "retry a stop", (u, p) => inbox.retryStop(inboxDeps(u), job[p], randomUUID())],
    ["work", "dismiss", (u, p) => inbox.dismissJob(inboxDeps(u), job[p])],
    ["work", "archive", (u, p) => archiveJobs(team(u), [job[p]])],
    ["work", "unarchive", (u, p) => unarchiveJobs(team(u), [job[p]])],
    ["work", "retry a repository's setup", (u, p) => retryOnboarding(repoDeps(u), { repo: REPOS[p] })],
    ["merge", "approve in the inbox", (u, p) => inbox.approveMerge(inboxDeps(u), job[p], randomUUID(), "head")],
    ["merge", "approve in run detail", (u, p) => inbox.approveFromRunDetail(inboxDeps(u), job[p], randomUUID(), "head")],
    ["manage", "change a repository", (u, p) => saveRepository(repoDeps(u) as never, repoInput(p))],
    ["manage", "save its secrets", (u, p) => saveRepoSecrets(repoDeps(u) as never, { repo: REPOS[p], values: { KEY: "v" } })],
    ["manage", "remove its secret", (u, p) => removeRepoSecret(repoDeps(u) as never, { repo: REPOS[p], name: "KEY" })],
    ["manage", "rebuild its image", (u, p) => rebuildRepoImage(repoDeps(u), { repo: REPOS[p] })],
    ["manage", "share a machine with it", (u, p) => shareWithProject(team(u), NOWHERE, place[p])],
    ["manage", "take someone off it", (u, p) => removeProjectPerson(team(u), { project: place[p], email: at("nobody") })],
    ["admin", "add an owner to it", (u, p) => put(u, place[p], ADMIN, "owner")],
    ["admin", "rename it", (u, p) => (p === "none" ? saveProject(team(u), { id: NOWHERE, name: "Roles none", repos: [] }) : saveProject(team(u), { id: place[p], name: p === "a" ? "Roles A" : "Roles B", repos: [REPOS[p]] }))],
    // To where it is already, so whoever may do it changes nothing.
    ["admin", "move its repository", (u, p) => moveRepository(team(u), { repo: REPOS[p], from: p === "none" ? null : place[p], to: p === "none" ? null : place[p] })],
    ["admin", "delete it", (u) => deleteProject(team(u), NOWHERE)],
  ];

  const check = (answer: Answer, allowed: boolean, what: string) => assert.equal(REFUSAL.test(answer?.message ?? ""), !allowed, `${what}: ${JSON.stringify(answer)}`);
  for (const [name, { user, may }] of Object.entries(people)) {
    for (const [needs, what, run] of anywhere) check((await run(user)) as Answer, may.all.includes(needs), `${name} asks to ${what}`);
    // The places share nothing, so they go side by side.
    await Promise.all(
      PLACES.map(async (p) => {
        for (const [needs, what, run] of inPlace) check((await run(user, p)) as Answer, needs === "admin" ? may.all.includes("admin") : may[p].includes(needs), `${name} asks to ${what} in ${p}`);
      }),
    );
  }
  assert.deepEqual([...new Set(filed.map((by) => by.toLowerCase()))].sort(), [ADMIN, ADDED, OWNER, MEMBER, MERGER].sort(), "only those who may work file");
  const approvedBy = async (p: Place) => (await db.select().from(intents).where(eq(intents.job_id, job[p]))).filter((i) => i.kind === "approve_merge").map((i) => (JSON.parse(i.detail!) as { actor: string }).actor.toLowerCase()).sort();
  const twice = (...emails: string[]) => emails.flatMap((e) => [e, e]).sort();
  assert.deepEqual([await approvedBy("a"), await approvedBy("b"), await approvedBy("none")], [twice(ADMIN, ADDED, OWNER, MERGER), twice(ADMIN, ADDED), twice(ADMIN, ADDED)], "approvals are recorded in the name of those who may, and nobody else's");

  assert.deepEqual(await inbox.approveMerge(inboxDeps(people.member!.user), job.a, randomUUID(), "head"), { ok: false, message: REFUSED.merge }, "a member without the switch is told why");
  assert.deepEqual(await inbox.approveMerge(inboxDeps(owner), job.b, randomUUID(), "head"), { ok: false, message: REFUSED.merge }, "and so is one who merges elsewhere");
  assert.deepEqual(await inbox.approveMerge(inboxDeps(people.viewer!.user), job.a, randomUUID(), "head"), { ok: false, message: REFUSED.work });
  const pulls = { pullRequest: async () => ({ state: "open" as const, baseRef: "main", title: "t", headSha: "h", mergeable: "mergeable" as const }), pullFiles: async () => [] };
  for (const [name, { user, may }] of Object.entries(people)) {
    for (const p of PLACES) assert.equal((await inbox.mergeTarget({ ...team(user), pulls }, job[p])) !== null, may[p].includes("merge"), `${name}: the merge dialog in ${p}`);
  }

  // --- what the Projects page and the forms offer
  const lists = async (user: User) => [(await readProjects(db, user)).filter((p) => p.name.startsWith("Roles ")).map((p) => p.name), (await projectNames(db, user)).filter((p) => p.name.startsWith("Roles ")).map((p) => [p.name, p.runs])];
  assert.deepEqual(await lists(admin), [["Roles A", "Roles B"], [["Roles A", true], ["Roles B", true]]]);
  assert.deepEqual(await lists(owner), [["Roles A"], [["Roles A", true], ["Roles B", false]]], "an owner opens only their own");
  assert.deepEqual(await lists(people.member!.user), [[], [["Roles A", false]]]);
  const repos = (user: User, needs?: ProjectCapability) => registryFor(user, registry, needs).map((r) => r.repo).filter((r) => r.startsWith("roles/"));
  assert.deepEqual([repos(admin), repos(owner), repos(owner, "manage"), repos(people.viewer!.user), repos(people.viewer!.user, "work"), repos(null)], [["roles/a", "roles/b", "roles/none"], ["roles/a", "roles/b"], ["roles/a"], ["roles/a"], [], []]);
  const loose = { ...newJob(people.member!.user), registry: async () => registryFor(people.member!.user, registry, "work") };
  assert.deepEqual(await createJob(loose, { ...draft, requestId: randomUUID() }), { ok: false, status: 400, message: "Pick a repository." }, "the factory's default isn't theirs, so nothing lands there");

  // --- an owner adds a repository to their own project only
  const adding = (user: User, project?: string) => {
    const created: unknown[] = [];
    const deps = { ...repoDeps(user), installable: async () => ({ repos: [{ repo: "roles/new" }], manageUrl: "u" }), create: async (...said: unknown[]) => void created.push(said) };
    return addRepository(deps as never, { repo: "roles/new", ...(project && { project }) }).then((outcome) => [outcome.ok, created[0] ?? (outcome as { message?: string }).message]);
  };
  assert.deepEqual(await adding(owner), [true, ["roles/new", OWNER, A]], "the one project they own needs no saying");
  assert.deepEqual(await adding(owner, B), [false, REFUSED.manage]);
  assert.deepEqual(await adding(admin), [true, ["roles/new", ADMIN, null]]);
  assert.deepEqual(await adding(admin, B), [true, ["roles/new", ADMIN, B]]);
  await ok(put(admin, B, OWNER, "owner"));
  assert.deepEqual(await adding(await who(OWNER)), [false, "Pick the project the repository goes to."]);
  await ok(put(admin, B, OWNER, "member"));

  // --- who answered is kept
  const taskId = randomUUID();
  made.push(taskId);
  await SOURCES.board.file!({ ...draft, requestId: taskId, backlog: true, labels: [{ group: "Repository", name: REPOS.a }] }, MEMBER);
  await db.insert(jobs).values({ ...linearJob("roles-regress-board", `${key}-X`, { repo: REPOS.a, person: MEMBER, stage: "waiting", question: "Which?", stage_at: new Date() }) });
  await inbox.answerQuestion(inboxDeps(people.member!.user), jobId("linear", "roles-regress-board"), randomUUID(), "The first");
  assert.equal((answers.at(-1) as unknown[])[3], MEMBER, "the source hears who answered");
  const boardJob = { external_id: taskId, stage_event_id: null } as unknown as Parameters<NonNullable<typeof SOURCES.board.reply>>[0];
  await SOURCES.board.reply!(boardJob, "r1", "The first", MEMBER);
  assert.equal((await db.select().from(taskComments).where(eq(taskComments.task_id, taskId)))[0]!.author, MEMBER, "and the Board shows it");

  // --- who a task can be assigned to
  const assignable = async (user: User, project: string | null) => inProject(await peopleFor(db, user), project).filter((e) => e === ADMIN || e.startsWith("roles-"));
  assert.deepEqual(await assignable(admin, A), [ADMIN, ADDED, MEMBER, MERGER, OWNER], "the admins first, and no viewer");
  assert.deepEqual(await assignable(admin, B), [ADMIN, ADDED, OTHER, OWNER]);
  assert.deepEqual(await assignable(admin, null), [ADMIN, ADDED], "a repository in no project is the admins'");
  assert.deepEqual(await assignable(people.member!.user, A), [ADMIN, ADDED, MEMBER, MERGER, OWNER]);
  assert.deepEqual(await assignable(people.viewer!.user, A), []);
  const seen = await peopleFor(db, people.member!.user);
  assert.equal(seen.some((p) => p.email === OTHER), false, "nobody from a project they aren't on");
  assert.deepEqual(seen.find((p) => p.email === OWNER)!.projects, [A], "nor what else someone is on");
  const assign = (assignee: string, repo: string) => createJob(newJob(admin), { ...draft, requestId: randomUUID(), repo, assignee });
  assert.equal((await assign(MEMBER, REPOS.a)).ok, true);
  const cant = (email: string) => ({ ok: false, message: `${email} can't be assigned tasks here.` });
  for (const [email, repo] of [[MEMBER, REPOS.b], [MEMBER, REPOS.none], [VIEWER, REPOS.a], ["stranger@example.com", REPOS.a]] as const) assert.deepEqual(await assign(email, repo), { ...cant(email), status: 400 }, `${email} in ${repo}`);

  // --- changes count from the next request
  await ok(put(owner, A, MERGER, "viewer", true));
  assert.equal(can(await who(MERGER), "work"), false, "a member made a viewer");
  await ok(put(owner, A, MERGER, "member", (await saved(A, MERGER))!.can_merge));
  assert.deepEqual([canIn(await who(MERGER), "work", A), canIn(await who(MERGER), "merge", A)], [true, false], "made a member again, they don't merge until told so");
  assert.equal(await ok(removeProjectPerson(team(owner), { project: A, email: "Roles-Member@example.com" })), `Removed ${MEMBER}.`);
  assert.equal(can(await who(MEMBER), "view"), false, "off their only project, they see nothing");
  assert.equal((await removeProjectPerson(team(owner), { project: A, email: MEMBER })).ok, false, "and are removed once");
  const edit = (assignee: string, repo: string = REPOS.a) => editTask(taskDeps(admin), taskId, { ...draft, title: "Show the total", assignee, repo });
  assert.equal((await db.select().from(tasks).where(eq(tasks.id, taskId)))[0]!.assignee, MEMBER, "their task stays theirs");
  await ok(edit(MEMBER));
  assert.deepEqual(await edit(MEMBER, REPOS.b), cant(MEMBER), "but goes to no other project with them");
  assert.deepEqual(await edit(VIEWER), cant(VIEWER), "nor to someone who can't work");
  // --- the Team page: everyone once, for admins only
  assert.deepEqual(await readTeam(db, owner), [], "an owner of a project doesn't see the team");
  const listed = async () => (await readTeam(db, admin)).filter((p) => p.email === ADMIN || p.email.startsWith("roles-"));
  const listing = await listed();
  assert.deepEqual([...new Set(listing.map((p) => p.email))].length, listing.length, "one row each, whatever they are");
  assert.deepEqual(listing.slice(0, 2).map((p) => [p.email, p.admin]), [[ADMIN, "fixed"], [ADDED, "added"]], "the admins first");
  assert.deepEqual(listing.find((p) => p.email === ADDED)!.projects, [{ id: A, name: "Roles A", role: "viewer", canMerge: false }], "an admin with the role they also have");
  assert.deepEqual(listing.find((p) => p.email === OWNER)!.projects.map((p) => [p.name, p.role]), [["Roles A", "owner"], ["Roles B", "member"]]);
  // Someone who is an admin and in both projects loses it all at once.
  const leaver = at("leaver");
  await ok(put(admin, A, leaver, "owner"));
  await ok(put(admin, B, leaver, "member"));
  await ok(addAdmin(team(admin), leaver));
  await db.insert(jobs).values(linearJob("roles-regress-leaver", `${key}-LEAVER`, { repo: REPOS.a, person: leaver, stage: "implementing", stage_at: new Date() }));
  const before = (await listed()).find((p) => p.email === leaver)!;
  assert.deepEqual([before.admin, before.projects.length, before.open], ["added", 2, 1]);
  assert.equal(await ok(removePerson(team(admin), " Roles-Leaver@Example.com ")), `${leaver} is off the team.`);
  assert.equal(can(await who(leaver), "view"), false, "nothing is left to open");
  assert.equal((await listed()).some((p) => p.email === leaver), false);
  assert.equal((await db.select().from(jobs).where(eq(jobs.id, jobId("linear", "roles-regress-leaver"))))[0]!.person, leaver, "their job stays theirs, to hand on");
  assert.deepEqual(await removePerson(team(admin), leaver), { ok: false, message: `${leaver} is not on the team.` });
  assert.match((await removePerson(team(added), ADMIN)).message, /set where the panel is deployed/);

  await ok(removeAdmin(team(admin), ADDED));
  assert.deepEqual([can(await who(ADDED), "view"), can(await who(ADDED), "work")], [true, false], "no admin any more, they are what they are on their project");

  // --- a deleted project leaves its work to the admins
  assert.match((await ok(deleteProject(team(admin), A)))!, /^Deleted Roles A\./);
  assert.deepEqual(await projectOf("a"), [null, null]);
  assert.equal(can(await who(ADDED), "view"), false);
  assert.deepEqual([canIn(await who(OWNER), "work", A), canIn(await who(OWNER), "work", B)], [false, true], "its people keep their other projects");
  assert.equal((await deleteProject(team(admin), A)).ok, false);
} finally {
  await clean();
}

console.log("roles regressions passed");
process.exit(0);
