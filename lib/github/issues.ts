import { z } from "zod";
import { ISSUE_LABEL, type LabeledIssue } from "../issue-intake";
import { forbidInTest } from "../test-mode";
import { GITHUB_API, githubRequest, installationTokens, type RepoName, type TokenSource } from "./app";

// What the runner reads to catch issues whose webhook never arrived; see runner/issues.ts.

const PER_PAGE = 100;
const MAX_PAGES = 5;

const listedSchema = z.array(
  z.object({
    html_url: z.string(),
    title: z.string(),
    body: z.string().nullable().optional(),
    user: z.object({ login: z.string() }).nullable(),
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
      if (i.pull_request === undefined) issues.push({ repo, url: i.html_url, title: i.title, body: i.body ?? "", author: i.user?.login ?? "ghost" });
    }
    if (listed.length < PER_PAGE) return { issues, complete: true };
  }
  return { issues, complete: false };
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
