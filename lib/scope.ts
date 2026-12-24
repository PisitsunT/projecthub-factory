import { and, eq, isNull, like, or, sql, type SQL } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";
import { accessOf, can, type SessionUser } from "./auth/owner";
import { GITHUB_FILER, ownsTask } from "./tasks";

// Whose work someone sees. An admin sees everyone's, and a project's owner all of that project's. In
// a project they are a member or viewer of, people see the tasks they filed, the ones assigned to
// them and the ones from GitHub issues, which are everyone's there, with their jobs and runs; in any
// other project nothing, whoever filed it. Machines are narrower: nobody, an admin included, sees
// another person's. Each list is filtered in its query, before it is sealed, and each lookup by id
// answers for a row out of reach as it does for a missing one.

/** "all", or one person by email in lower case: every row of the projects in `all`, and in those in `own` only what is theirs. */
export type Scope = "all" | { person: string; all: readonly string[]; own: readonly string[] };

/** Null for someone in no project, who sees nothing. */
export function scopeOf(user: SessionUser | null | undefined): Scope | null {
  const access = accessOf(user);
  if (!access) return null;
  if (access.admin) return "all";
  const ids = (owned: boolean) => access.projects.filter((p) => (p.role === "owner") === owned).map((p) => p.id);
  return { person: user!.email.trim().toLowerCase(), all: ids(true), own: ids(false) };
}

export type Whose = { person: string | null; created_by: string | null; project: string | null };

/** Whether a row is in the scope, by its project, who has it and who filed it; one of no project is only in "all". */
export function inScope(scope: Scope | null, row: Whose): boolean {
  if (scope === "all") return true;
  if (!scope || !row.project) return false;
  return scope.all.includes(row.project) || (scope.own.includes(row.project) && (row.person === scope.person || ownsTask(scope.person, row.created_by)));
}

/** `inScope` as a query's condition, given a table that has the columns; undefined when nothing is left out. */
export function scoped(scope: Scope, of: Record<keyof Whose, PgColumn>): SQL | undefined {
  if (scope === "all") return undefined;
  const within = (ids: readonly string[]) => or(...ids.map((id) => eq(of.project, id)));
  const theirs = or(eq(of.person, scope.person), eq(of.created_by, scope.person), like(of.created_by, `${GITHUB_FILER}%`));
  // A scope of no project finds nothing: undefined would leave nothing out.
  return or(within(scope.all), scope.own.length > 0 ? and(within(scope.own), theirs) : undefined) ?? sql`false`;
}

/** Whose machines someone sees: their own, those shared with everyone or with a project of theirs, and for an admin every one that is nobody's. */
export type MachineScope = { person: string; projects: readonly string[]; setsUp: boolean };

export function machineScopeOf(user: SessionUser | null | undefined): MachineScope | null {
  const access = accessOf(user);
  return access && { person: user!.email.trim().toLowerCase(), projects: access.projects.map((p) => p.id), setsUp: can(user, "admin") };
}

export const scopedMachines = (scope: MachineScope, of: { person: PgColumn; shared: PgColumn; project: PgColumn }): SQL =>
  or(eq(of.person, scope.person), eq(of.shared, true), ...scope.projects.map((id) => eq(of.project, id)), scope.setsUp ? isNull(of.person) : undefined)!;
