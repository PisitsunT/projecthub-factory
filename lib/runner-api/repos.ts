import { and, asc, eq, getTableColumns, sql } from "drizzle-orm";
import { z } from "zod";
import { repoSettings, type RepoSettingsRow } from "../../db/schema";
import { GitHubError, minting, type Minted, type RepoName } from "../github/app";
import { reconcileIssues, type LabeledIssue } from "../issue-intake";
import { ONBOARDING_STATES, type OnboardingDetail } from "../onboarding";
import { forgetSecretNames, recordSecretNames } from "../repo-onboarding";
import { Refusal, repoInReach, type Ctx } from "./scope";

/** What a machine learns of a repository out of its reach: only what routes a label, so a job for that repository isn't sent to the default one instead. */
const routingOnly = (r: RepoSettingsRow): RepoSettingsRow => ({
  repo: r.repo,
  display_name: r.display_name,
  task_prefix: r.task_prefix,
  is_default: r.is_default,
  enabled: r.enabled,
  project_id: r.project_id,
  provider: null,
  execution: null,
  base_branch: null,
  autonomy: "off",
  ci_intake: "off",
  test_prune: "off",
  protected_paths: null,
  max_changed_lines: null,
  require_bugbot: true,
  fix_rounds: 0,
  onboarding_state: null,
  onboarding_detail: null,
  onboarding_started_at: null,
  onboarding_at: null,
  updated_at: r.updated_at,
  updated_by: "",
});

export async function readRepos({ db, me }: Ctx): Promise<RepoSettingsRow[]> {
  const rows = await db
    .select({ ...getTableColumns(repoSettings), reached: sql<boolean>`${repoInReach(me)}` })
    .from(repoSettings)
    .orderBy(asc(repoSettings.repo));
  return rows.map(({ reached, ...row }) => (reached ? row : routingOnly(row)));
}

async function needsRepo({ db, me }: Ctx, repo: string) {
  const [mine] = await db.select({ repo: repoSettings.repo }).from(repoSettings).where(and(eq(repoSettings.repo, repo), repoInReach(me)));
  if (!mine) throw new Refusal(`This machine can't work in ${repo}.`);
}

/**
 * A token for one repository the machine may work in, for an hour. A new one each time, since the
 * runner keeps it and asks again when GitHub refuses it or too little of the hour is left.
 */
export async function githubToken({ db, me }: Ctx, { repo }: { repo: string }): Promise<Minted> {
  const [mine] = await db.select({ repo: repoSettings.repo }).from(repoSettings).where(and(sql`lower(${repoSettings.repo}) = lower(${repo})`, repoInReach(me)));
  if (!mine) throw new Refusal(`This machine can't work in ${repo}.`);
  try {
    return await minting.app(mine.repo as RepoName);
  } catch (error) {
    if (error instanceof GitHubError && error.status === 404) throw new Refusal(`The GitHub App can't reach ${mine.repo}. Install the App on it.`);
    throw error;
  }
}

const stateInput = z.enum(ONBOARDING_STATES).nullable();
const detailInput = z.custom<OnboardingDetail | null>((v) => v === null || (typeof v === "object" && !Array.isArray(v)));
export const onboardingInput = z.strictObject({
  repo: z.string(),
  /** The state and detail the change was worked out from. */
  from: z.strictObject({ state: stateInput, detail: detailInput }),
  to: z.strictObject({ state: stateInput, detail: detailInput, require_bugbot: z.boolean().optional() }),
  at: z.date(),
});

/** Moves a repo's onboarding on if it is still where the runner read it; false when it moved, and the runner reads again. */
export async function changeOnboarding({ db, me }: Ctx, { repo, from, to, at }: z.output<typeof onboardingInput>): Promise<boolean> {
  const changed = await db
    .update(repoSettings)
    .set({
      onboarding_detail: to.detail,
      onboarding_state: to.state,
      ...(to.state !== from.state && { onboarding_at: at }),
      ...(to.require_bugbot !== undefined && { require_bugbot: to.require_bugbot }),
    })
    .where(
      and(
        eq(repoSettings.repo, repo),
        repoInReach(me),
        sql`${repoSettings.onboarding_state} is not distinct from ${from.state}`,
        sql`${repoSettings.onboarding_detail} is not distinct from ${from.detail === null ? null : JSON.stringify(from.detail)}::jsonb`,
      ),
    )
    .returning({ repo: repoSettings.repo });
  return changed.length > 0;
}

export const secretsInput = z.strictObject({ repo: z.string(), names: z.array(z.string()) });

/** Records which of a repo's secrets scripts/repo-secret.ts put in Modal; the values never come here. */
export async function saveSecretNames(ctx: Ctx, { repo, names }: z.output<typeof secretsInput>): Promise<void> {
  await needsRepo(ctx, repo);
  await recordSecretNames(ctx.db, repo, names, new Date());
}

/** Records which ones it took out of Modal. */
export async function dropSecretNames(ctx: Ctx, { repo, names }: z.output<typeof secretsInput>): Promise<void> {
  await needsRepo(ctx, repo);
  await forgetSecretNames(ctx.db, repo, names, new Date());
}

/** The enabled repos whose issues the machine reads: those it may work in. */
export const issueRepos = async ({ db, me }: Ctx): Promise<string[]> =>
  (await db.select({ repo: repoSettings.repo }).from(repoSettings).where(and(eq(repoSettings.enabled, true), repoInReach(me)))).map((r) => r.repo);

export const issuesInput = z.strictObject({
  repo: z.string(),
  issues: z.array(z.strictObject({ repo: z.string(), url: z.string(), title: z.string(), body: z.string(), author: z.string(), labels: z.array(z.string()).optional() }) satisfies z.ZodType<LabeledIssue>),
  complete: z.boolean(),
  readAt: z.date(),
});

export async function importIssues(ctx: Ctx, { repo, issues, complete, readAt }: z.output<typeof issuesInput>) {
  await needsRepo(ctx, repo);
  const its = `https://github.com/${repo}/issues/`.toLowerCase();
  if (issues.some((i) => i.repo.toLowerCase() !== repo.toLowerCase() || !i.url.toLowerCase().startsWith(its))) throw new Refusal(`An issue is not one of ${repo}'s.`);
  return reconcileIssues(ctx.db, repo, issues, { complete, readAt });
}
