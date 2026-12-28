import { and, eq, isNull, or, sql, type SQL } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type * as schema from "../../db/schema";
import { intents, jobs, repoSettings } from "../../db/schema";
import { mayRun } from "../machine-owner";

// What a machine's key reaches. Every operation in this folder goes through one of these, so what a
// runner sends only ever narrows its own machine's work; `me` always comes from the key.

export type Db = NodePgDatabase<typeof schema>;
export type Ctx = { db: Db; me: string };

/** A request the machine may not make, or that no longer applies; its message goes back to the runner. */
export class Refusal extends Error {}

/** The job may run on this machine: by its pin, its person and its project. */
export const runnable = (me: string) => mayRun(me, sql`${jobs.person}`, sql`${jobs.target_machine_id}`, sql`${jobs.project}`);

/** Never null, as `=` is for a job no machine holds: these conditions are negated too, and `not null` lets a row slip through. */
const heldBy = (me: string): SQL => sql`${jobs.machine_id} is not distinct from ${me}`;

/** Jobs the machine may read: those it holds, and those it could take. */
export const visible = (me: string): SQL => or(heldBy(me), runnable(me))!;

/** Jobs the machine may change: those it holds, and those it could take that no machine is working on. */
export const writable = (me: string): SQL => or(heldBy(me), and(or(isNull(jobs.machine_id), eq(jobs.stage, "failed")), runnable(me)))!;

/** A repository whose jobs may run here, or that this machine has a job in, such as one pinned to it. */
export const repoInReach = (me: string): SQL =>
  sql`(${mayRun(me, sql`null::text`, sql`null::text`, sql`${repoSettings.project_id}`)} or exists (select 1 from jobs held where held.repo = ${repoSettings.repo} and (held.machine_id = ${me} or held.target_machine_id = ${me})))`;

/** The repo is registered and out of this machine's reach; one nobody registered belongs to no project. */
const foreignRepo = (me: string, matches: SQL) => sql`exists (select 1 from ${repoSettings} where ${matches} and not ${repoInReach(me)})`;
export const foreignRepoNamed = (me: string, repo: SQL) => foreignRepo(me, sql`lower(${repoSettings.repo}) = lower(${repo})`);

/** The job a key or an id names exists and is out of this machine's reach. */
export const foreignJob = (me: string, matches: SQL) => sql`exists (select 1 from ${jobs} where ${matches} and not ${visible(me)})`;

/**
 * Intents the machine may read and take: those of a job it may read, and those of no job unless
 * they are about a repository out of its reach. A claim names its machine in detail.
 */
export const intentInReach = (me: string): SQL =>
  sql`(not ${foreignJob(me, sql`${jobs.id} = ${intents.job_id}`)}
    and (${intents.kind} <> 'claim' or ${intents.detail} is null or ${intents.detail} = ${me})
    and (${intents.kind} not in ('onboard_repo', 'rebuild_repo_image') or not ${foreignRepoNamed(me, sql`${intents.detail}`)})
    and (${intents.kind} not in ('repo_push', 'main_ci_failed') or not ${foreignRepoNamed(me, sql`case when ${intents.kind} in ('repo_push', 'main_ci_failed') then ${intents.detail}::jsonb->>'repo' end`)})
    and (${intents.pr_url} is null or not ${foreignRepoNamed(me, sql`substring(${intents.pr_url} from '^https://github\\.com/([^/]+/[^/]+)/')`)}))`;
