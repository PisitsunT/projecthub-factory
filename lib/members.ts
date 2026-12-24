import { asc, eq } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { z } from "zod";
import type * as schema from "@/db/schema";
import { members, type MemberRow } from "@/db/schema";
import { can, isAllowlisted, isOwner, ownerEmails, type SessionUser } from "@/lib/auth/owner";
import { MEMBER_ROLES } from "@/lib/auth/roles";
import { releaseMachinesOf } from "@/lib/machine-owner";

// The team besides the owners: who may open the panel, as what, and whether they may merge. A row
// only says what an address may do; the person still needs an account whose email is verified.

type Db = Pick<NodePgDatabase<typeof schema>, "select" | "insert" | "delete">;

const normal = (email: string) => email.trim().toLowerCase();

export const readMembers = (db: Db): Promise<MemberRow[]> => db.select().from(members).orderBy(asc(members.email));

/**
 * The session's person with what they may do. Built from the two fields it needs, so nothing else a
 * session carries can pass for access. An owner or an unverified address isn't looked up.
 */
export async function withAccess(db: Db, session: { email: string; emailVerified: boolean } | null | undefined): Promise<SessionUser | null> {
  if (!session) return null;
  // One spelling of an address everywhere, since it is what says whose a task is.
  const user: SessionUser = { email: normal(session.email), emailVerified: session.emailVerified };
  if (!user.emailVerified || isOwner(user)) return user;
  const [row] = await db.select().from(members).where(eq(members.email, user.email));
  return row ? { ...user, access: { role: row.role, canMerge: row.can_merge } } : user;
}

/** Everyone who can work, and so have a task. */
export async function readPeople(db: Db): Promise<string[]> {
  const rows = await readMembers(db);
  return [...new Set([...ownerEmails(), ...rows.filter((m) => m.role === "member").map((m) => m.email)])];
}

/** Who `user` can give a task to: anyone who can work. Whoever filed it goes on seeing it. */
export const peopleFor = async (db: Db, user: SessionUser | null | undefined): Promise<string[]> => (can(user, "work") ? readPeople(db) : []);

export type MemberDeps = { db: NodePgDatabase<typeof schema>; user: () => Promise<SessionUser | null | undefined>; now?: () => Date };
export type MemberOutcome = { ok: true; message: string } | { ok: false; message: string };

const OWNER_ONLY = "Only the factory owner can change the team.";
const FIXED = "An owner is set in FACTORY_OWNER_EMAILS, not here.";
const emailSchema = z.string().trim().toLowerCase().pipe(z.email("Enter a valid email address."));

export const memberInputSchema = z.object({ email: emailSchema, role: z.enum(MEMBER_ROLES), canMerge: z.boolean() });
export type MemberInput = z.infer<typeof memberInputSchema>;

/** Adds someone, or changes what they may do. It counts from their next request. */
export async function saveMember(deps: MemberDeps, input: unknown): Promise<MemberOutcome> {
  const user = await deps.user();
  if (!user || !can(user, "admin")) return { ok: false, message: OWNER_ONLY };
  const parsed = memberInputSchema.safeParse(input);
  if (!parsed.success) return { ok: false, message: parsed.error.issues[0]?.message ?? "The member is not valid." };
  const { email, role, canMerge } = parsed.data;
  if (isAllowlisted(email)) return { ok: false, message: FIXED };
  const at = (deps.now ?? (() => new Date()))();
  // A viewer who becomes a member again must not merge because of a switch from before.
  const change = { role, can_merge: role === "member" && canMerge, updated_at: at, updated_by: user.email };
  await deps.db.transaction(async (tx) => {
    await tx
      .insert(members)
      .values({ email, ...change, created_at: at })
      .onConflictDoUpdate({ target: members.email, set: change });
    if (role === "viewer") await releaseMachinesOf(tx, email);
  });
  return { ok: true, message: `Saved ${email}.` };
}

/** Takes someone off the team. Their account stays, and opens nothing; their machines are nobody's. */
export async function removeMember(deps: MemberDeps, input: unknown): Promise<MemberOutcome> {
  if (!can(await deps.user(), "admin")) return { ok: false, message: OWNER_ONLY };
  const email = emailSchema.safeParse(input);
  if (!email.success) return { ok: false, message: "Enter a valid email address." };
  const gone = await deps.db.transaction(async (tx) => {
    const [row] = await tx.delete(members).where(eq(members.email, email.data)).returning({ email: members.email });
    if (row) await releaseMachinesOf(tx, row.email);
    return row;
  });
  return gone ? { ok: true, message: `Removed ${gone.email}.` } : { ok: false, message: `${email.data} is not on the team.` };
}
