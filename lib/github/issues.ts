import { z } from "zod";
import { ISSUE_LABEL, type LabeledIssue } from "../issue-intake";
import { forbidInTest } from "../test-mode";
import { GITHUB_API, GitHubError, githubRequest, installationTokens, type RepoName, type TokenSource } from "./app";

// What the runner does with a repo's issues: reads the labelled ones whose webhook never arrived
// (runner/issues.ts) and closes one whose task is done (lib/sources/board.ts).

const PER_PAGE = 100;
const MAX_PAGES = 5;

const listedSchema = z.array(
  z.object({
    html_url: z.string(),
    title: z.string(),
    body: z.string().nullable().optional(),
    user: z.object({ login: z.string() }).nullable(),
    /** GitHub documents a label as an object or, rarely, its bare name. */
    labels: z.array(z.union([z.string(), z.object({ name: z.string().nullish() })])).default([]),
    /** GitHub lists pull requests as issues too; only those carry this. */
    pull_request: z.unknown().optional(),
  }),
);

type Options = { api?: string; tokens?: Pick<TokenSource, "get"> };

/** The repo's open issues with the factory label. `complete` is false when there were more than were read. */
export async function labeledIssues(repo: RepoName, { api = GITHUB_API, tokens = installationTokens }: Options = {}): Promise<{ issues: LabeledIssue[]; complete: boolean }> {
  if (api === GITHUB_API) forbidInTest("the GitHub App");
  const token = await tokens.get(repo);
  const issues: LabeledIssue[] = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const { json } = await githubRequest(api, token, "GET", `/repos/${repo}/issues?state=open&labels=${encodeURIComponent(ISSUE_LABEL)}&sort=created&direction=asc&per_page=${PER_PAGE}&page=${page}`);
    const listed = listedSchema.parse(json);
    for (const i of listed) {
      if (i.pull_request !== undefined) continue;
      const labels = i.labels.flatMap((label) => (typeof label === "string" ? label : label.name) ?? []);
      issues.push({ repo, url: i.html_url, title: i.title, body: i.body ?? "", author: i.user?.login ?? "ghost", labels });
    }
    if (listed.length < PER_PAGE) return { issues, complete: true };
  }
  return { issues, complete: false };
}

/** GitHub's answers that asking again won't change: no access, a deleted or transferred issue, issues turned off. */
const CANNOT_CLOSE = new Set([301, 403, 404, 410, 422]);

/**
 * Closes an issue as completed; one already closed stays as it is. GitHub closes an issue its pull
 * request `Fixes` only on a merge into the default branch, so the factory does it for any base.
 */
export async function closeIssue(repo: RepoName, number: number, { api = GITHUB_API, tokens = installationTokens }: Options = {}): Promise<"closed" | "refused"> {
  if (api === GITHUB_API) forbidInTest("the GitHub App");
  try {
    await githubRequest(api, await tokens.get(repo), "PATCH", `/repos/${repo}/issues/${number}`, { body: { state: "closed", state_reason: "completed" } });
    return "closed";
  } catch (error) {
    if (error instanceof GitHubError && CANNOT_CLOSE.has(error.status) && !/rate limit/i.test(error.message)) return "refused";
    throw error;
  }
}

/** Creates the factory label where the repo has none, so there is something to put on an issue. */
export async function ensureFactoryLabel(repo: RepoName, { api = GITHUB_API, tokens = installationTokens }: Options = {}): Promise<"exists" | "created"> {
  if (api === GITHUB_API) forbidInTest("the GitHub App");
  const token = await tokens.get(repo);
  const { status } = await githubRequest(api, token, "GET", `/repos/${repo}/labels/${encodeURIComponent(ISSUE_LABEL)}`, { allow: [404] });
  if (status !== 404) return "exists";
  // 422 is another runner that created it in between.
  const made = await githubRequest(api, token, "POST", `/repos/${repo}/labels`, {
    body: { name: ISSUE_LABEL, color: "5319e7", description: "Adds the issue to the factory's backlog" },
    allow: [422],
  });
  return made.status === 422 ? "exists" : "created";
}
