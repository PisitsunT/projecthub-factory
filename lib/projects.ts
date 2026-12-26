import { and, asc, eq, inArray, ne, notInArray, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type * as schema from "@/db/schema";
import { projectMembers, projects, repoSettings } from "@/db/schema";
import { accessOf, can, type SessionUser } from "@/lib/auth/owner";
import { allowsIn, mayManage, PROJECT_ROLES, ROLE_LABELS, type ProjectCapability, type ProjectRole } from "@/lib/auth/roles";
import { lockClaims, releaseProjectMachines, settleMachines, unpinStrays } from "@/lib/machine-owner";
import { emailSchema, type MemberDeps, type MemberOutcome } from "@/lib/members";
import { REPO_NAME } from "@/lib/repo-name";
import type { Registry } from "@/lib/repositories";

// A project is a set of repositories and the people on it. An admin makes one, picks its repositories
// and says who owns it; an owner then adds its members and viewers. Which project a job or a task
// belongs to follows from its repository, by the triggers of migration 0047.

type Db = NodePgDatabase<typeof schema>;

export type ProjectPerson = { email: string; role: ProjectRole; canMerge: boolean };
export type Project = { id: string; name: string; repos: string[]; people: ProjectPerson[] };

/** The projects someone runs, with their repositories and people: every one for an admin. */
export async function readProjects(db: Pick<Db, "select">, user: SessionUser | null | undefined): Promise<Project[]> {
  const access = accessOf(user);
  const [rows, repos, people] = await Promise.all([
    db.select({ id: projects.id, name: projects.name }).from(projects).orderBy(sql`lower(${projects.name})`),
    db.select({ repo: repoSettings.repo, project: repoSettings.project_id }).from(repoSettings).orderBy(asc(repoSettings.repo)),
    db.select().from(projectMembers).orderBy(asc(projectMembers.email)),
  ]);
  return rows
    .filter((p) => allowsIn(access, "manage", p.id))
    .map((p) => ({
      ...p,
      repos: repos.filter((r) => r.project === p.id).map((r) => r.repo),
      people: people
        .filter((m) => m.project_id === p.id)
        .map((m) => ({ email: m.email, role: m.role, canMerge: m.can_merge }))
        .sort((a, b) => PROJECT_ROLES.indexOf(a.role) - PROJECT_ROLES.indexOf(b.role)),
    }));
}

/** The projects someone sees, by name, each with whether they run it: every one for an admin. */
export async function projectNames(db: Pick<Db, "select">, user: SessionUser | null | undefined): Promise<{ id: string; name: string; runs: boolean }[]> {
  const access = accessOf(user);
  if (!access) return [];
  if (!access.admin) return access.projects.map(({ id, name, role }) => ({ id, name, runs: role === "owner" }));
  const rows = await db.select({ id: projects.id, name: projects.name }).from(projects).orderBy(sql`lower(${projects.name})`);
  return rows.map((p) => ({ ...p, runs: true }));
}

/** The repositories of the projects someone is in, or with `capability` those where they may do it. An admin has them all. */
export function registryFor<R extends Registry[number]>(user: SessionUser | null | undefined, registry: readonly R[], capability?: ProjectCapability): R[] {
  const access = accessOf(user);
  if (!access) return [];
  if (access.admin) return [...registry];
  return registry.filter((r) => (capability ? allowsIn(access, capability, r.project_id) : access.projects.some((p) => p.id === r.project_id)));
}

export type ProjectDeps = MemberDeps;
export type ProjectOutcome = MemberOutcome;
/** `id` is the project's, so the page can open one it just made. */
export type SavedProject = { ok: true; message: string; id: string } | { ok: false; message: string };

const refuse = (message: string) => ({ ok: false, message }) as const;
const ADMIN_ONLY = "Only an admin can create, change or delete a project.";
const GONE = "This project is gone. Reload the page.";
const idSchema = z.string().trim().min(1);
const repoSchema = z.string().regex(REPO_NAME, "Name the repo as owner/name.");

export const projectInputSchema = z.object({
  /** Null makes a new one. */
  id: idSchema.nullable(),
  name: z.string().trim().min(1, "Give the project a name.").max(60, "Keep the name under 60 characters."),
  /** Every repository it has; one it had and that isn't here is left to the admins. Left out, they stay as they are. */
  repos: z.array(repoSchema).optional(),
});
export type ProjectInput = z.input<typeof projectInputSchema>;

/** Makes a project, or renames one, and sets the repositories it is given, taking them from the project they were in. */
export async function saveProject(deps: ProjectDeps, input: unknown): Promise<SavedProject> {
  const user = await deps.user();
  if (!user || !can(user, "admin")) return refuse(ADMIN_ONLY);
  const parsed = projectInputSchema.safeParse(input);
  if (!parsed.success) return refuse(parsed.error.issues[0]?.message ?? "The project is not valid.");
  const { name } = parsed.data;
  const repos = parsed.data.repos && [...new Set(parsed.data.repos)];
  const at = (deps.now ?? (() => new Date()))();
  return deps.db.transaction(async (tx): Promise<SavedProject> => {
    // Also one save at a time, so two projects can't take a name or a repository together.
    await lockClaims(tx);
    const known = await tx.select({ id: projects.id, name: projects.name }).from(projects);
    if (known.some((p) => p.id !== parsed.data.id && p.name.toLowerCase() === name.toLowerCase())) return refuse(`Another project is already named ${name}.`);
    if (parsed.data.id && !known.some((p) => p.id === parsed.data.id)) return refuse(GONE);
    const found = repos?.length ? await tx.select({ repo: repoSettings.repo }).from(repoSettings).where(inArray(repoSettings.repo, repos)) : [];
    const unknown = (repos ?? []).filter((repo) => !found.some((r) => r.repo === repo));
    if (unknown.length > 0) return refuse(`${unknown.join(", ")} is not a registered repository.`);
    const id = parsed.data.id ?? randomUUID();
    const change = { name, updated_at: at, updated_by: user.email };
    if (parsed.data.id) await tx.update(projects).set(change).where(eq(projects.id, id));
    else await tx.insert(projects).values({ id, created_at: at, ...change });
    if (repos) {
      await tx
        .update(repoSettings)
        .set({ project_id: null })
        .where(and(eq(repoSettings.project_id, id), repos.length > 0 ? notInArray(repoSettings.repo, repos) : undefined));
      if (repos.length > 0) await tx.update(repoSettings).set({ project_id: id }).where(inArray(repoSettings.repo, repos));
      await unpinStrays(tx);
    }
    return { ok: true, message: `Saved ${name}.`, id };
  });
}

const moveSchema = z.object({
  repo: repoSchema,
  /** The project the page showed it in; null for none. */
  from: idSchema.nullable(),
  /** Null leaves it to the admins. */
  to: idSchema.nullable(),
});
export type RepoMove = z.input<typeof moveSchema>;

/** Moves one repository, with its work, to a project or out of the one it is in. The others stay as they are, whatever the page showed. */
export async function moveRepository(deps: ProjectDeps, input: unknown): Promise<ProjectOutcome> {
  if (!can(await deps.user(), "admin")) return refuse(ADMIN_ONLY);
  const parsed = moveSchema.safeParse(input);
  if (!parsed.success) return refuse(parsed.error.issues[0]?.message ?? "The move is not valid.");
  const { repo, from, to } = parsed.data;
  return deps.db.transaction(async (tx): Promise<ProjectOutcome> => {
    await lockClaims(tx);
    const [target] = to === null ? [] : await tx.select({ name: projects.name }).from(projects).where(eq(projects.id, to));
    if (to !== null && !target) return refuse(GONE);
    const [row] = await tx.select({ project: repoSettings.project_id }).from(repoSettings).where(eq(repoSettings.repo, repo)).for("update");
    if (!row) return refuse(`${repo} is not a registered repository.`);
    // Someone moved it since the page was read; this move would undo theirs.
    if (row.project !== from) return refuse(`${repo} was moved in the meantime. Check where it is now.`);
    await tx.update(repoSettings).set({ project_id: to }).where(eq(repoSettings.repo, repo));
    await unpinStrays(tx);
    return { ok: true, message: target ? `${repo} is in ${target.name} now.` : `${repo} is in no project now.` };
  });
}

/** Deletes a project. Its repositories and their work stay, for the admins until another project has them; its people keep their other projects. */
export async function deleteProject(deps: ProjectDeps, input: unknown): Promise<ProjectOutcome> {
  if (!can(await deps.user(), "admin")) return refuse(ADMIN_ONLY);
  const id = idSchema.safeParse(input);
  if (!id.success) return refuse(GONE);
  return deps.db.transaction(async (tx): Promise<ProjectOutcome> => {
    const people = await tx.select({ email: projectMembers.email }).from(projectMembers).where(eq(projectMembers.project_id, id.data));
    await releaseProjectMachines(tx, id.data);
    const [gone] = await tx.delete(projects).where(eq(projects.id, id.data)).returning({ name: projects.name });
    if (!gone) return refuse(GONE);
    for (const { email } of people) await settleMachines(tx, email);
    await unpinStrays(tx);
    return { ok: true, message: `Deleted ${gone.name}. Its repositories are in no project now.` };
  });
}

export const personInputSchema = z.object({ project: idSchema, email: emailSchema, role: z.enum(PROJECT_ROLES), canMerge: z.boolean() });
export type PersonInput = z.input<typeof personInputSchema>;

const MANAGE_ONLY = "Only an admin or an owner of the project can change who is on it.";
const OWNERS = "Only an admin can add, change or remove an owner of a project.";

/** Puts someone on a project, or changes what they are in it. It counts from their next request. */
export async function saveProjectPerson(deps: ProjectDeps, input: unknown): Promise<ProjectOutcome> {
  const user = await deps.user();
  const access = accessOf(user);
  const parsed = personInputSchema.safeParse(input);
  if (!parsed.success) return can(user, "lead") ? refuse(parsed.error.issues[0]?.message ?? "The person is not valid.") : refuse(MANAGE_ONLY);
  const { project, email, role } = parsed.data;
  if (!allowsIn(access, "manage", project)) return refuse(MANAGE_ONLY);
  if (!mayManage(access, project, role)) return refuse(OWNERS);
  const at = (deps.now ?? (() => new Date()))();
  // A viewer who becomes a member again must not merge because of a switch from before.
  const change = { role, can_merge: role === "member" && parsed.data.canMerge, updated_at: at, updated_by: user!.email };
  return deps.db.transaction(async (tx): Promise<ProjectOutcome> => {
    await lockClaims(tx);
    // Held to the end, so the project can't be deleted under the row.
    const [found] = await tx.select({ name: projects.name }).from(projects).where(eq(projects.id, project)).for("share");
    if (!found) return refuse(GONE);
    // The condition is checked on the row as it is when written, so someone just made an owner isn't changed.
    const [row] = await tx
      .insert(projectMembers)
      .values({ project_id: project, email, ...change, created_at: at })
      .onConflictDoUpdate({
        target: [projectMembers.project_id, projectMembers.email],
        set: change,
        setWhere: mayManage(access, project, "owner") ? undefined : ne(projectMembers.role, "owner"),
      })
      .returning({ email: projectMembers.email });
    if (!row) return refuse(OWNERS);
    if (role === "viewer") await settleMachines(tx, email);
    return { ok: true, message: `${email} is ${role === "owner" ? "an" : "a"} ${ROLE_LABELS[role].toLowerCase()} of ${found.name}.` };
  });
}

/** Takes someone off a project. Its tasks they have stay theirs, for whoever runs the project to hand on. */
export async function removeProjectPerson(deps: ProjectDeps, input: unknown): Promise<ProjectOutcome> {
  const access = accessOf(await deps.user());
  const parsed = z.object({ project: idSchema, email: emailSchema }).safeParse(input);
  if (!parsed.success || !allowsIn(access, "manage", parsed.data.project)) return refuse(MANAGE_ONLY);
  const { project, email } = parsed.data;
  const theirs = and(eq(projectMembers.project_id, project), eq(projectMembers.email, email));
  return deps.db.transaction(async (tx): Promise<ProjectOutcome> => {
    await lockClaims(tx);
    const [row] = await tx.select({ role: projectMembers.role }).from(projectMembers).where(theirs).for("update");
    if (!row) return refuse(`${email} is not on this project.`);
    if (!mayManage(access, project, row.role)) return refuse(OWNERS);
    await tx.delete(projectMembers).where(theirs);
    await settleMachines(tx, email);
    return { ok: true, message: `Removed ${email}.` };
  });
}
