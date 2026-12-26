import { and, eq, isNotNull, notInArray, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type * as schema from "@/db/schema";
import { jobs, members, projectMembers } from "@/db/schema";
import { adminEmails, can, isAllowlisted, type SessionUser } from "@/lib/auth/owner";
import type { ProjectAccess } from "@/lib/auth/roles";
import { lockClaims, settleMachines } from "@/lib/machine-owner";
import { emailSchema, readAdmins, type MemberDeps, type MemberOutcome } from "@/lib/members";
import { readProjects } from "@/lib/projects";

// Everyone who may open the panel, one row each, for the Team page. Whose machine is whose is left
// out: nobody sees another person's, an admin included.

type Db = NodePgDatabase<typeof schema>;

export type TeamPerson = {
  email: string;
  /** `fixed` is set where the panel is deployed, so nothing here changes it. */
  admin: "fixed" | "added" | null;
  /** Whether they have an account with a verified email, which signing in takes; null when it can't be read. */
  account: boolean | null;
  /** Their jobs that are not over. */
  open: number;
  projects: ProjectAccess[];
};

/** The verified addresses in Neon Auth's own table. It isn't ours to migrate, so a database without it only leaves the page without that hint. */
async function readAccounts(db: Pick<Db, "execute">): Promise<Set<string> | null> {
  try {
    const { rows } = await db.execute<{ email: string }>(sql`select lower(email) as email from neon_auth."user" where "emailVerified"`);
    return new Set(rows.map((r) => r.email));
  } catch (error) {
    console.error("team: could not read the accounts", error);
    return null;
  }
}

/** The admins, then everyone else on a project. Nobody for someone who is no admin. */
export async function readTeam(db: Db, user: SessionUser | null | undefined): Promise<TeamPerson[]> {
  if (!can(user, "admin")) return [];
  const [added, projects, accounts, open] = await Promise.all([
    readAdmins(db),
    readProjects(db, user),
    readAccounts(db),
    db
      .select({ person: jobs.person, open: sql<number>`count(*)::int` })
      .from(jobs)
      .where(and(isNotNull(jobs.person), notInArray(jobs.stage, ["merged", "failed"])))
      .groupBy(jobs.person),
  ]);
  const fixed = adminEmails();
  const admins = [...new Set([...fixed, ...added.map((m) => m.email)])];
  const others = [...new Set(projects.flatMap((p) => p.people.map((m) => m.email)))].filter((email) => !admins.includes(email)).sort();
  return [...admins, ...others].map((email) => ({
    email,
    admin: fixed.includes(email) ? "fixed" : admins.includes(email) ? "added" : null,
    account: accounts && accounts.has(email),
    open: open.find((o) => o.person === email)?.open ?? 0,
    projects: projects.flatMap(({ id, name, people }) => people.filter((m) => m.email === email).map(({ role, canMerge }) => ({ id, name, role, canMerge }))),
  }));
}

/** Takes away everything someone is in the factory, together. Their tasks stay theirs to hand on, and their account opens nothing. */
export async function removePerson(deps: MemberDeps, input: unknown): Promise<MemberOutcome> {
  if (!can(await deps.user(), "admin")) return { ok: false, message: "Only an admin can remove someone from the team." };
  const parsed = emailSchema.safeParse(input);
  if (!parsed.success) return { ok: false, message: parsed.error.issues[0]!.message };
  const email = parsed.data;
  if (isAllowlisted(email)) return { ok: false, message: "This admin is set where the panel is deployed, in FACTORY_ADMIN_EMAILS." };
  return deps.db.transaction(async (tx): Promise<MemberOutcome> => {
    await lockClaims(tx);
    const admin = await tx.delete(members).where(eq(members.email, email)).returning({ email: members.email });
    const roles = await tx.delete(projectMembers).where(eq(projectMembers.email, email)).returning({ email: projectMembers.email });
    if (admin.length + roles.length === 0) return { ok: false, message: `${email} is not on the team.` };
    await settleMachines(tx, email);
    return { ok: true, message: `${email} is off the team.` };
  });
}
