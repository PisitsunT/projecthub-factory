import { and, asc, eq, inArray, ne } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { z } from "zod";
import type * as schema from "@/db/schema";
import { machines, members, projectMembers, projects, type MemberRow } from "@/db/schema";
import { accessOf, adminEmails, can, canIn, isAllowlisted, type SessionUser } from "@/lib/auth/owner";
import type { Access, ProjectAccess } from "@/lib/auth/roles";
import { lockClaims, settleMachines } from "@/lib/machine-owner";
import type { Person } from "@/lib/people";

// Who someone is to the factory: whether they are an admin and what they are in each project. The
// Team page edits the admins here; lib/projects.ts edits who is on a project. A row only says what an
// address may do; the person still needs an account whose email is verified.

type Db = Pick<NodePgDatabase<typeof schema>, "select">;

const normal = (email: string) => email.trim().toLowerCase();

/** The admins added on the Team page. */
export const readAdmins = (db: Db): Promise<MemberRow[]> => db.select().from(members).where(eq(members.role, "admin")).orderBy(asc(members.email));

/** What each of these addresses, in lower case, may do; one on no project and no admin is left out. Only for addresses whose owner proved them. */
export async function readAccess(db: Db, emails: readonly string[]): Promise<Map<string, Access>> {
  const wanted = [...new Set(emails)];
  if (wanted.length === 0) return new Map();
  const [admins, rows] = await Promise.all([
    db.select({ email: members.email }).from(members).where(and(inArray(members.email, wanted), eq(members.role, "admin"))),
    db
      .select({ email: projectMembers.email, id: projects.id, name: projects.name, role: projectMembers.role, canMerge: projectMembers.can_merge })
      .from(projectMembers)
      .innerJoin(projects, eq(projects.id, projectMembers.project_id))
      .where(inArray(projectMembers.email, wanted))
      .orderBy(asc(projects.name)),
  ]);
  return new Map(
    wanted.flatMap((email): [string, Access][] => {
      const admin = isAllowlisted(email) || admins.some((a) => a.email === email);
      const theirs: ProjectAccess[] = rows.filter((r) => r.email === email).map(({ id, name, role, canMerge }) => ({ id, name, role, canMerge }));
      return admin || theirs.length > 0 ? [[email, { admin, projects: theirs }]] : [];
    }),
  );
}

/**
 * The session's person with what they may do. Built from the two fields it needs, so nothing else a
 * session carries can pass for access. An unverified address isn't looked up.
 */
export async function withAccess(db: Db, session: { email: string; emailVerified: boolean } | null | undefined): Promise<SessionUser | null> {
  if (!session) return null;
  // One spelling of an address everywhere, since it is what says whose a task is.
  const user: SessionUser = { email: normal(session.email), emailVerified: session.emailVerified };
  if (!user.emailVerified) return user;
  const access = (await readAccess(db, [user.email])).get(user.email);
  return access ? { ...user, access } : user;
}

/** The admins, then whoever works in a project, each with the projects. */
async function readPeople(db: Db): Promise<Person[]> {
  const [admins, rows] = await Promise.all([
    readAdmins(db),
    db.select({ email: projectMembers.email, project: projectMembers.project_id }).from(projectMembers).where(ne(projectMembers.role, "viewer")).orderBy(asc(projectMembers.email)),
  ]);
  const everywhere = [...new Set([...adminEmails(), ...admins.map((m) => m.email)])];
  const others = [...new Set(rows.map((r) => r.email))].filter((email) => !everywhere.includes(email));
  return [
    ...everywhere.map((email) => ({ email, projects: null })),
    ...others.map((email) => ({ email, projects: rows.filter((r) => r.email === email).map((r) => r.project) })),
  ];
}

/** Who `user` can give a task to, in the projects they work in. Whoever filed it goes on seeing it. */
export async function peopleFor(db: Db, user: SessionUser | null | undefined): Promise<Person[]> {
  if (!can(user, "work")) return [];
  const people = await readPeople(db);
  if (can(user, "admin")) return people;
  return people.flatMap((person) => {
    const shared = person.projects?.filter((id) => canIn(user, "work", id));
    // Nothing about who else is on a project they aren't in.
    return shared ? (shared.length > 0 ? [{ ...person, projects: shared }] : []) : [person];
  });
}

export type MemberDeps = { db: NodePgDatabase<typeof schema>; user: () => Promise<SessionUser | null | undefined>; now?: () => Date };
export type MemberOutcome = { ok: true; message: string } | { ok: false; message: string };

const ADMIN_ONLY = "Only an admin can change who is an admin.";
const FIXED = "This admin is set where the panel is deployed, in FACTORY_ADMIN_EMAILS.";
export const emailSchema = z.string().trim().toLowerCase().pipe(z.email("Enter a valid email address."));

/** Makes someone an admin. It counts from their next request. */
export async function addAdmin(deps: MemberDeps, input: unknown): Promise<MemberOutcome> {
  const user = await deps.user();
  if (!user || !accessOf(user)?.admin) return { ok: false, message: ADMIN_ONLY };
  const parsed = emailSchema.safeParse(input);
  if (!parsed.success) return { ok: false, message: parsed.error.issues[0]!.message };
  const email = parsed.data;
  if (isAllowlisted(email)) return { ok: false, message: FIXED };
  const at = (deps.now ?? (() => new Date()))();
  return deps.db.transaction(async (tx): Promise<MemberOutcome> => {
    await lockClaims(tx);
    await tx.insert(members).values({ email, role: "admin", created_at: at, updated_at: at, updated_by: user.email }).onConflictDoNothing();
    await tx.update(machines).set({ any_project: true }).where(eq(machines.person, email));
    return { ok: true, message: `${email} is an admin.` };
  });
}

/** Someone is no admin any more, and is left with what they are in each project. */
export async function removeAdmin(deps: MemberDeps, input: unknown): Promise<MemberOutcome> {
  const user = await deps.user();
  if (!can(user, "admin")) return { ok: false, message: ADMIN_ONLY };
  const parsed = emailSchema.safeParse(input);
  if (!parsed.success) return { ok: false, message: parsed.error.issues[0]!.message };
  const email = parsed.data;
  if (isAllowlisted(email)) return { ok: false, message: FIXED };
  return deps.db.transaction(async (tx): Promise<MemberOutcome> => {
    await lockClaims(tx);
    const [gone] = await tx.delete(members).where(and(eq(members.email, email), eq(members.role, "admin"))).returning({ email: members.email });
    if (!gone) return { ok: false, message: `${email} is not an admin.` };
    await settleMachines(tx, email);
    return { ok: true, message: `${email} is no admin any more.` };
  });
}
