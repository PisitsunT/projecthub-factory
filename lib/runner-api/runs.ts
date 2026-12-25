import { and, eq, gt, inArray, isNotNull, like, sql, type SQL } from "drizzle-orm";
import { agents, jobEvidence, jobs, runs, type AgentRow, type JobEvidenceRow, type JobRow, type RunRow } from "../../db/schema";
import { unclaimedRunsWithPr } from "../conflicts";
import { attemptBranch } from "../factory";
import type { PricingOverrides } from "../pricing";
import type { JobId } from "../sources/shapes";
import { branchCosts, type BranchCost } from "../spend";
import { foreignJob, foreignRepoNamed, visible, type Ctx } from "./scope";

/** Runs of a job the machine may read, and those of no job unless their repository is out of its reach. */
const runInReach = (me: string): SQL => sql`(not ${foreignJob(me, sql`${jobs.key} = ${runs.job_key}`)} and (exists (select 1 from ${jobs} where ${jobs.key} = ${runs.job_key}) or not ${foreignRepoNamed(me, sql`coalesce(${runs.repo}, '')`)}))`;

export type RecentRun = { run: RunRow } & { [C in "sandbox_id" | "sandbox_snapshot" | "stage"]: JobRow[C] | null };

/** Factory runs with an event in the last week, whose usage may lag behind their transcripts. */
export const recentRuns = ({ db, me }: Ctx, keys: readonly string[] | undefined): Promise<RecentRun[]> =>
  db
    .select({ run: runs, sandbox_id: jobs.sandbox_id, sandbox_snapshot: jobs.sandbox_snapshot, stage: jobs.stage })
    .from(runs)
    .leftJoin(jobs, eq(jobs.key, runs.job_key))
    .where(and(isNotNull(runs.job_key), gt(runs.last_event_at, new Date(Date.now() - 7 * 86_400_000)), keys && inArray(runs.job_key, [...keys]), runInReach(me)));

export const agentsOf = ({ db, me }: Ctx, session: string): Promise<AgentRow[]> =>
  db
    .select()
    .from(agents)
    .where(and(eq(agents.session_id, session), sql`exists (select 1 from ${runs} where ${runs.session_id} = ${agents.session_id} and ${runInReach(me)})`));

export const codexRuns = ({ db, me }: Ctx, key: string): Promise<RunRow[]> => db.select().from(runs).where(and(eq(runs.job_key, key), like(runs.session_id, "mcp:%"), runInReach(me)));

export const unclaimedRuns = ({ db, me }: Ctx): Promise<RunRow[]> => unclaimedRunsWithPr(db, runInReach(me));

export const evidenceOf = ({ db, me }: Ctx, key: string, attempt: number): Promise<JobEvidenceRow[]> =>
  db
    .select()
    .from(jobEvidence)
    .where(and(eq(jobEvidence.job_key, key), eq(jobEvidence.attempt, attempt), sql`exists (select 1 from ${jobs} where ${jobs.key} = ${jobEvidence.job_key} and ${visible(me)})`));

/** What the current attempt of each of these jobs spent, by its branch. */
export async function costsOf({ db, me }: Ctx, ids: readonly JobId[], pricing: PricingOverrides | undefined): Promise<Record<string, BranchCost>> {
  if (ids.length === 0) return {};
  const rows = await db.select({ key: jobs.key, attempt: jobs.attempt }).from(jobs).where(and(inArray(jobs.id, [...ids]), visible(me)));
  return branchCosts(db, rows.map((j) => attemptBranch(j.key, j.attempt)), pricing);
}
