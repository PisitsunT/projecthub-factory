import { REPO_NAME } from "./repo-name";

/** What the jobs page and the inbox last showed, so a page without `?repo` opens on it. */
export const REPO_FILTER_COOKIE = "jobs_repo";

/** `?repo=all` shows every repo, even when the cookie remembers one. */
export const ALL_REPOS = "all";

const PROJECT = "project:";

/** The filter that shows every repo of a project. */
export const projectFilter = (id: string) => `${PROJECT}${id}`;

const known = (raw: string) => raw === ALL_REPOS || REPO_NAME.test(raw) || /^project:[\w-]{1,100}$/.test(raw);

const pick = (raw: unknown) => (typeof raw === "string" && known(raw) ? raw : undefined);

/** The repo to show, or a project as `project:<id>`: a valid `?repo` wins over the cookie; null shows every repo. */
export function repoFilter(param: unknown, cookie: unknown): string | null {
  const chosen = pick(param) ?? pick(cookie);
  return chosen === undefined || chosen === ALL_REPOS ? null : chosen;
}

/** Whether the filter shows work in this repo and project. */
export function inFilter(filter: string | null, of: { repo: string | null | undefined; project: string | null }) {
  if (filter === null) return true;
  return filter.startsWith(PROJECT) ? of.project !== null && filter === projectFilter(of.project) : filter === of.repo;
}
