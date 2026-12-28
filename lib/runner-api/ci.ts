import { and, eq, gte, notInArray, sql } from "drizzle-orm";
import { jobs, repoSettings, tasks } from "../../db/schema";
import { CI_LOOP_LIMIT, CI_LOOP_WINDOW_MS, CI_TAG, ciFileInput, type CiFileInput, type CiSkip } from "../ci-intake";
import { checkMark, ciTaskDraft, ciTaskId, distinctChecks } from "../ci-task";
import { createBoardAdapter } from "../sources";
import { repoInReach, type Ctx } from "./scope";

export { ciFileInput };

// What a red base branch becomes (lib/ci-intake.ts). The runner has read the commit's checks from
// GitHub and checked that the commit is still the branch's tip; what is left to decide is in the
// factory's own database, so it is decided here, in one transaction-free pass that is safe to run
// twice: the task's id comes from the repo and the commit.

export type CiFiled = { filed: string; url: string; mode: "backlog" | "ready" } | { would: "backlog" | "ready" } | { skipped: CiSkip };

const skip = (reason: CiSkip): CiFiled => ({ skipped: reason });

const taggedForRepo = (repo: string) => and(sql`${tasks.tags} @> ${JSON.stringify([CI_TAG])}::jsonb`, sql`${tasks.overrides} -> 'repository' @> ${JSON.stringify([repo])}::jsonb`);

/** Files the task for a failed base branch, or says why it did not. */
export async function fileCiFailure(ctx: Ctx, raw: CiFileInput): Promise<CiFiled> {
  const input = ciFileInput.parse(raw);
  const { db, me } = ctx;
  const [settings] = await db
    .select({ repo: repoSettings.repo, mode: repoSettings.ci_intake, enabled: repoSettings.enabled })
    .from(repoSettings)
    .where(and(sql`lower(${repoSettings.repo}) = lower(${input.repo})`, repoInReach(me)));
  if (!settings || !settings.enabled) return skip("the repo is not registered or is disabled");
  if (settings.mode === "off") return skip("intake is off for this repo");
  const repo = settings.repo;
  const mode = settings.mode;

  const id = ciTaskId(repo, input.sha);
  const [same] = await db.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, id));
  if (same) return skip("this commit already has a task");

  // The factory's own merge: the post-merge watch reverts it, or has.
  const [watched] = await db
    .select({ id: jobs.id })
    .from(jobs)
    .where(and(sql`${jobs.merge_decision} -> 'merged' ->> 'sha' = ${input.sha}`, sql`${jobs.merge_decision} -> 'watch' ->> 'state' in ('watching', 'reverted', 'revert_failed')`));
  if (watched) return skip("the factory's own merge is being watched or was reverted");

  const [open] = await db
    .select({ id: tasks.id })
    .from(tasks)
    .where(and(taggedForRepo(repo), notInArray(tasks.status, ["done", "failed", "canceled"])));
  if (open) return skip("an open CI-failure task covers this repo");

  const since = new Date(input.at.getTime() - CI_LOOP_WINDOW_MS);
  const recent = await db
    .select({ status: tasks.status, description: tasks.description })
    .from(tasks)
    .where(and(taggedForRepo(repo), gte(tasks.created_at, since)));
  if (recent.length >= input.maxPerDay) return skip("the daily limit is reached");

  // A check two repairs already failed to fix is left to a person.
  const stuck = (name: string) => recent.filter((t) => (t.status === "failed" || t.status === "canceled") && t.description.includes(checkMark(name))).length >= CI_LOOP_LIMIT;
  const failed = distinctChecks(input.failed).filter((c) => !stuck(c.name));
  if (failed.length === 0) return skip("two repairs of this check failed in the last day");

  if (input.dry) return { would: mode };
  const filed = await createBoardAdapter(async () => db).file!(ciTaskDraft({ ...input, repo, failed }, mode));
  return { filed: filed.key, url: filed.url, mode };
}
