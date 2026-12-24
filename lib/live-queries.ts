import { createRealtime } from "@neon/realtime/server";
import { drizzleAdapter } from "@neon/realtime-drizzle";
import { and, asc, desc, eq, getTableColumns, ne } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/db/client";
import { agents, auditLog, events, jobEvidence, jobs, machines, runs, taskComments, tasks } from "@/db/schema";
import { isJobKey } from "@/lib/factory";
import { taskNumber } from "@/lib/tasks";
import type { JobId } from "@/lib/sources/shapes";
import { assertAccess, assertScope } from "@/lib/auth/server";
import { liveUpdates } from "@/lib/live-mode";
import { scoped, scopedMachines, type MachineScope, type Scope } from "@/lib/scope";
import { TASK_WHOSE } from "@/lib/task-claims";

const createPanelRealtime = () =>
  createRealtime({
    secret: process.env.NEON_REALTIME_SECRET!,
    db: new URL(process.env.DATABASE_URL!).pathname.slice(1),
    adapter: drizzleAdapter(),
  });

type SealableQuery = Parameters<ReturnType<typeof createPanelRealtime>["seal"]>[0]["query"];

// A preview build has no Realtime secret, and createRealtime rejects a missing one.
const realtime = liveUpdates ? createPanelRealtime() : null;

export const RUN_LIMIT = 200;
export const AGENT_OVERVIEW_LIMIT = 1000;
export const SESSION_AGENT_LIMIT = 200;
export const FEED_LIMIT = 50;

// Live queries must be deterministic, so none of these read the clock.

// Each list takes whose rows it holds (assertScope), since a sealed query is all the browser needs to
// go on reading them. The queries by id below it check nothing: ask jobIdForKey, seesRun or seesTask first.

export const runsQuery = (scope: Scope) =>
  db
    .select(getTableColumns(runs))
    .from(runs)
    .where(scoped(scope, runs))
    .orderBy(desc(runs.last_event_at))
    .limit(RUN_LIMIT);

/** Feeds per-card agent counts and cost on the board. */
export const agentsOverviewQuery = (scope: Scope) =>
  db
    .select(getTableColumns(agents))
    .from(agents)
    .where(scoped(scope, agents))
    .orderBy(desc(agents.started_at))
    .limit(AGENT_OVERVIEW_LIMIT);

export const sessionAgentsQuery = (sessionId: string) =>
  db
    .select(getTableColumns(agents))
    .from(agents)
    .where(eq(agents.session_id, sessionId))
    .orderBy(agents.started_at)
    .limit(SESSION_AGENT_LIMIT);

export const sessionEventsQuery = (sessionId: string) =>
  db
    .select(getTableColumns(events))
    .from(events)
    // Usage snapshots arrive every half minute and would push everything else out of the feed.
    .where(and(eq(events.session_id, sessionId), ne(events.kind, "usage")))
    .orderBy(desc(events.at), desc(events.event_id))
    .limit(FEED_LIMIT);

export const JOB_LIMIT = 200;

export const jobsQuery = (scope: Scope) =>
  db
    .select(getTableColumns(jobs))
    .from(jobs)
    .where(scoped(scope, jobs))
    .orderBy(desc(jobs.claimed_at))
    .limit(JOB_LIMIT);

export const TASK_LIMIT = 200;

/** The Board's open tasks, so finished work never pushes the backlog out. */
export const tasksQuery = (scope: Scope) =>
  db
    .select(getTableColumns(tasks))
    .from(tasks)
    .where(and(ne(tasks.status, "done"), ne(tasks.status, "canceled"), scoped(scope, TASK_WHOSE)))
    .orderBy(desc(tasks.number))
    .limit(TASK_LIMIT);

export const taskQuery = (id: string) => db.select(getTableColumns(tasks)).from(tasks).where(eq(tasks.id, id));

export const COMMENT_LIMIT = 200;

export const taskCommentsQuery = (id: string) =>
  db
    .select(getTableColumns(taskComments))
    .from(taskComments)
    .where(eq(taskComments.task_id, id))
    .orderBy(desc(taskComments.created_at), desc(taskComments.id))
    .limit(COMMENT_LIMIT);

export async function taskIdForKey(key: string) {
  const scope = await assertScope();
  const number = taskNumber(key);
  if (number === undefined) return undefined;
  const [row] = await db.select({ id: tasks.id }).from(tasks).where(and(eq(tasks.number, number), scoped(scope, TASK_WHOSE)));
  return row?.id;
}

export async function seesTask(id: string) {
  const scope = await assertScope();
  const [row] = await db.select({ id: tasks.id }).from(tasks).where(and(eq(tasks.id, id), scoped(scope, TASK_WHOSE)));
  return row !== undefined;
}

export const parseTaskId = (value: string) => z.uuid().safeParse(value).data;

/** Someone's own machines and the shared ones; take the scope from assertMachineScope. */
export const machinesQuery = (scope: MachineScope) =>
  db.select(getTableColumns(machines)).from(machines).where(scopedMachines(scope, machines)).orderBy(asc(machines.name), asc(machines.id));

export const STAGE_HISTORY_LIMIT = 100;

export const sessionStagesQuery = (sessionId: string) =>
  db
    .select(getTableColumns(events))
    .from(events)
    .where(and(eq(events.session_id, sessionId), eq(events.kind, "stage")))
    .orderBy(asc(events.at), asc(events.event_id))
    .limit(STAGE_HISTORY_LIMIT);

/** Every stage report for a job, across all the sessions that worked on it. */
export const jobStagesQuery = (jobKey: string) =>
  db
    .select(getTableColumns(events))
    .from(events)
    .where(and(eq(events.job_key, jobKey), eq(events.kind, "stage")))
    .orderBy(asc(events.at), asc(events.event_id))
    .limit(STAGE_HISTORY_LIMIT);

export const AUDIT_LIMIT = 50;

export const jobAuditQuery = (jobId: JobId) =>
  db
    .select(getTableColumns(auditLog))
    .from(auditLog)
    .where(eq(auditLog.job_id, jobId))
    .orderBy(desc(auditLog.at), desc(auditLog.id))
    .limit(AUDIT_LIMIT);

export const EVIDENCE_LIMIT = 20;

/** The checks run at each of the job's commits, newest first. */
export const jobEvidenceQuery = (jobKey: string) =>
  db
    .select(getTableColumns(jobEvidence))
    .from(jobEvidence)
    .where(eq(jobEvidence.job_key, jobKey))
    .orderBy(desc(jobEvidence.recorded_at), desc(jobEvidence.sha))
    .limit(EVIDENCE_LIMIT);

/** The job's id if the signed-in person sees it; undefined for a missing one and for someone else's. */
export async function jobIdForKey(jobKey: string) {
  const scope = await assertScope();
  const [row] = await db.select({ id: jobs.id }).from(jobs).where(and(eq(jobs.key, jobKey), scoped(scope, jobs)));
  return row?.id;
}

/** The job a run works on; null when the signed-in person doesn't see the run. */
export async function runJob(sessionId: string) {
  const scope = await assertScope();
  const [row] = await db
    .select({ jobKey: runs.job_key, jobId: jobs.id })
    .from(runs)
    .leftJoin(jobs, eq(jobs.key, runs.job_key))
    .where(and(eq(runs.session_id, sessionId), scoped(scope, runs)));
  // Whoever sees everything may open a run the factory hasn't recorded yet.
  if (!row && scope !== "all") return null;
  return { jobKey: row?.jobKey ?? undefined, jobId: row?.jobId ?? undefined };
}

export const seesRun = async (sessionId: string) => (await runJob(sessionId)) !== null;

/** Runs the query for server rendering and seals it for the browser subscription. */
export async function load<Q extends SealableQuery>(
  query: Q,
) {
  await assertAccess();
  const [initialData, sealedQuery] = await Promise.all([
    query,
    realtime ? realtime.seal({ query }) : null,
  ]);
  return { initialData, sealedQuery };
}

/** Answers a live route's renewal with a fresh seal of the same query. */
export async function sealedResponse(query: SealableQuery) {
  await assertAccess();
  if (!realtime) return Response.json({ error: "Live updates are off" }, { status: 404 });
  return Response.json(await realtime.seal({ query }), {
    headers: { "Cache-Control": "no-store" },
  });
}

export const parseJobKey = (value: string) => (isJobKey(value) ? value : undefined);
