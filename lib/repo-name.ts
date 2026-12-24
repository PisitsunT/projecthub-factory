import type { RepoSettingsRow } from "../db/schema";

// Kept apart from lib/repositories.ts so client components can name repos without bundling the database.

/** A GitHub full name, owner/name. */
export const REPO_NAME = /^[\w.-]+\/[\w.-]+$/;

/** The name part of owner/name. */
export const repoName = (repo: string) => repo.slice(repo.indexOf("/") + 1);

type NamedRepo = Pick<RepoSettingsRow, "repo" | "display_name">;

export const displayName = (row: NamedRepo) => row.display_name ?? repoName(row.repo);

/** The repos a Repository label names: by display name, else by name part, else by full name. More than one is ambiguous. */
export function labelMatches<R extends NamedRepo>(registry: readonly R[], name: string): R[] {
  for (const key of [displayName, (r: NamedRepo) => repoName(r.repo), (r: NamedRepo) => r.repo]) {
    const matches = registry.filter((r) => key(r).toLowerCase() === name.toLowerCase());
    if (matches.length > 0) return matches;
  }
  return [];
}
