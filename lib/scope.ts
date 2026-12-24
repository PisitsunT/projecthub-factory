import { eq, isNull, like, or, type SQL } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";
import { accessOf, isOwner, type SessionUser } from "./auth/owner";
import { GITHUB_FILER, ownsTask } from "./tasks";

// Whose work someone sees. Members and viewers see the tasks they filed, the ones assigned to them
// and the ones from GitHub issues, which are everyone's, with their jobs and runs, and nobody
// else's; owners, who approve and hand out work, see everyone's. Machines are narrower: nobody, an
// owner included, sees another person's. Each list is filtered in its query, before it is sealed,
// and each lookup by id answers for someone else's row as it does for a missing one.

/** "all", or the one person whose rows count, by email in lower case. */
export type Scope = "all" | { person: string };

/** Null for someone not on the team, who sees nothing. */
export function scopeOf(user: SessionUser | null | undefined): Scope | null {
  const access = accessOf(user);
  if (!access) return null;
  return access.role === "owner" ? "all" : { person: user!.email.trim().toLowerCase() };
}

/** Whether a row is in the scope, by who has it and who filed it; one that is nobody's is only in "all". */
export const inScope = (scope: Scope | null, row: { person: string | null; created_by: string | null }) =>
  scope === "all" || (scope !== null && (row.person === scope.person || ownsTask(scope.person, row.created_by)));

/** `inScope` as a query's condition, given a table that has both columns; undefined when nothing is left out. */
export const scoped = (scope: Scope, of: { person: PgColumn; created_by: PgColumn }): SQL | undefined =>
  scope === "all" ? undefined : or(eq(of.person, scope.person), eq(of.created_by, scope.person), like(of.created_by, `${GITHUB_FILER}%`));

/** Whose machines someone sees: their own and the shared ones, and for an owner the new ones nobody has set up yet. */
export type MachineScope = { person: string; setsUp: boolean };

export const machineScopeOf = (user: SessionUser | null | undefined): MachineScope | null =>
  accessOf(user) ? { person: user!.email.trim().toLowerCase(), setsUp: isOwner(user) } : null;

export const scopedMachines = (scope: MachineScope, of: { person: PgColumn; shared: PgColumn }): SQL =>
  or(eq(of.person, scope.person), eq(of.shared, true), scope.setsUp ? isNull(of.person) : undefined)!;
