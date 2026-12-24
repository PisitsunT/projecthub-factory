import { db } from "../db/client";
import type { RepoName } from "../lib/github/app";
import { ensureFactoryLabel, labeledIssues } from "../lib/github/issues";
import { intakeRepos, reconcileIssues } from "../lib/issue-intake";

/** Repos whose label this process has looked for; one the owner deletes later is not made again until a restart. */
const labelChecked = new Set<string>();

type Github = { ensureFactoryLabel: typeof ensureFactoryLabel; labeledIssues: typeof labeledIssues };

/** Imports labelled issues the webhook missed, and takes back backlog tasks whose issue closed or lost its label. */
export async function syncIssues(github: Github = { ensureFactoryLabel, labeledIssues }) {
  const changed: Record<string, { imported: number; withdrawn: number }> = {};
  const labels: string[] = [];
  const errors: string[] = [];
  for (const repo of await intakeRepos(db)) {
    // One repo the App lost access to must not hold back the others.
    try {
      if (!labelChecked.has(repo)) {
        if ((await github.ensureFactoryLabel(repo as RepoName)) === "created") labels.push(repo);
        labelChecked.add(repo);
      }
      const readAt = new Date();
      const { issues, complete } = await github.labeledIssues(repo as RepoName);
      const result = await reconcileIssues(db, repo, issues, { complete, readAt });
      if (result.imported > 0 || result.withdrawn > 0) changed[repo] = result;
    } catch (error) {
      errors.push(`${repo}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return { changed, ...(labels.length > 0 && { labelsCreated: labels }), ...(errors.length > 0 && { errors }) };
}
