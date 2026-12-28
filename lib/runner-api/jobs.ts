import { randomUUID } from "node:crypto";
import { and, asc, eq, getTableColumns, inArray, isNotNull, isNull, ne, not, or, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import { auditLog, codexSlotLeases, jobs, repoSettings, runs, type AuditRow, type JobRow } from "../../db/schema";
import { heldStoppingSql, PENDING, stopDeliverableSql, stoppingSql } from "../binding";
import { attemptBranchSql } from "../branch-sql";
import { STAGES } from "../events";
import { executionSchema } from "../execution";
import { jobLimit } from "../machine-jobs";
import type { FixRound } from "../pr-fixes";
import { IN_FLIGHT } from "../stages";
import type { JobId } from "../sources/shapes";
import { stopSchema, type StopRecord } from "../stop";
import type { TicketRecord } from "../ticket-overrides";
import { Refusal, runnable, visible, writable, type Ctx, type Db } from "./scope";

// Reading and writing jobs for a runner. It asks by named conditions and writes named columns; the
// scope is added here, so neither can widen it.

export const id = z.custom<JobId>((v) => typeof v === "string" && v.includes(":"));
const strings = z.array(z.string()).readonly();
type Column = keyof JobRow;
const columns = getTableColumns(jobs);
const columnName = z.custom<Column>((v) => typeof v === "string" && Object.hasOwn(columns, v));

const pending = sql`${jobs.t3_thread_id} like ${`${PENDING}%`}`;

/** The conditions a query may name, each the SQL its own module works with. */
const FLAGS = {
  pendingLaunch: pending,
  noPendingLaunch: or(isNull(jobs.t3_thread_id), not(pending))!,
  stopping: stoppingSql,
  notStopping: sql`not ${stoppingSql}`,
  stopDeliverable: stopDeliverableSql!,
  holdsSandbox: or(isNotNull(jobs.sandbox_id), isNotNull(jobs.sandbox_snapshot), isNotNull(jobs.codex_slot))!,
  unsynced: and(isNotNull(jobs.stage_event_id), or(isNull(jobs.synced_event_id), ne(jobs.synced_event_id, jobs.stage_event_id)))!,
  merging: sql`coalesce(${jobs.merge_decision}, '{}'::jsonb) ? 'merging'`,
  merged: sql`coalesce(${jobs.merge_decision}, '{}'::jsonb) ? 'merged'`,
  notMerged: sql`not (coalesce(${jobs.merge_decision}, '{}'::jsonb) ? 'merged')`,
  watchingMerge: sql`${jobs.merge_decision}->'watch'->>'state' = 'watching'`,
} satisfies Record<string, SQL>;
const flag = z.enum(Object.keys(FLAGS) as [keyof typeof FLAGS, ...(keyof typeof FLAGS)[]]);
const flagged = (names: readonly (keyof typeof FLAGS)[] | undefined) => (names ?? []).map((name) => FLAGS[name]);

export const findInput = z.strictObject({
  /** `mine` this machine holds, `free` nobody does; left out, any it may read. */
  held: z.enum(["mine", "mine or free"]).optional(),
  ids: z.array(id).readonly().optional(),
  keys: strings.optional(),
  source: z.string().optional(),
  stages: z.array(z.custom<JobRow["stage"]>((v) => typeof v === "string")).readonly().optional(),
  not_merged_stage: z.boolean().optional(),
  set: z.array(columnName).optional(),
  unset: z.array(columnName).optional(),
  is: z.array(flag).optional(),
  merged_since: z.date().optional(),
  order: z.enum(["key", "claimed"]).optional(),
});

export async function findJobs({ db, me }: Ctx, q: z.output<typeof findInput>): Promise<JobRow[]> {
  const mine = eq(jobs.machine_id, me);
  const query = db
    .select()
    .from(jobs)
    .where(
      and(
        q.held === "mine" ? mine : q.held === "mine or free" ? or(mine, and(isNull(jobs.machine_id), runnable(me))) : visible(me),
        q.ids && inArray(jobs.id, [...q.ids]),
        q.keys && inArray(jobs.key, [...q.keys]),
        q.source === undefined ? undefined : sql`${jobs.source} = ${q.source}`,
        q.stages && inArray(jobs.stage, [...q.stages]),
        q.not_merged_stage ? ne(jobs.stage, "merged") : undefined,
        ...(q.set ?? []).map((c) => isNotNull(columns[c])),
        ...(q.unset ?? []).map((c) => isNull(columns[c])),
        ...flagged(q.is),
        q.merged_since && sql`(${jobs.merge_decision}->'merged'->>'at')::timestamptz > ${q.merged_since.toISOString()}::timestamptz`,
      ),
    );
  return q.order === "claimed" ? query.orderBy(asc(jobs.claimed_at), asc(jobs.key)) : query.orderBy(asc(jobs.key));
}

/** What a runner writes on a job itself. What says whose the job is and where it may run is not here. */
const SETTABLE = [
  "stage", "stage_at", "stage_summary", "question", "stage_event_id", "synced_event_id", "resume_context", "delivered_reply_ids",
  "answered_at", "answer", "conflict_head", "nudged_at", "nudged_stage", "stop_sent_to", "stop_event_id", "stop", "t3_thread_id", "machine_id",
  "provider", "model", "execution", "ticket_overrides", "base_branch", "quiet_minutes", "sandbox_id", "sandbox_snapshot", "codex_slot", "merge_decision",
  "attempt_note", "dismissed_at", "updated_at",
] as const satisfies readonly Column[];
export type JobPatch = Partial<Pick<JobRow, (typeof SETTABLE)[number]>>;
type Values = Partial<{ [C in Column]: JobRow[C] }>;

function fits(name: string, value: unknown) {
  const column = columns[name as Column];
  if (value === null) return !column.notNull;
  switch (column.dataType) {
    case "date":
      return value instanceof Date && !Number.isNaN(value.getTime());
    case "string":
      return typeof value === "string" && (!column.enumValues?.length || (column.enumValues as readonly string[]).includes(value));
    case "json":
      return typeof value === "object";
    default:
      return typeof value === column.dataType;
  }
}
const valuesOf = <T>(allowed: readonly string[]) =>
  z.custom<T>((v) => typeof v === "object" && v !== null && Object.entries(v).every(([name, value]) => value === undefined || (allowed.includes(name) && fits(name, value))));
const compared = valuesOf<Values>((Object.keys(columns) as Column[]).filter((c) => ["string", "number"].includes(columns[c].dataType)));

export const auditInput = z.strictObject({
  id: z.string().min(1).optional(),
  at: z.date(),
  actor: z.string().min(1),
  action: z.enum(["merge_requested", "merge_succeeded", "merge_failed", "merge_decided", "sandbox_login_failed", "override_fallback", "review_dropped"]),
  target: z.string(),
  head_sha: z.string(),
  result: z.custom<AuditRow["result"]>((v) => v === null || (typeof v === "string" && auditLog.result.enumValues.includes(v as never))),
  detail: z.string().max(2000),
});
export type RunnerAudit = z.output<typeof auditInput>;

export const writeAudit = (db: Pick<Db, "insert">, job_id: JobId, row: z.output<typeof auditInput>) =>
  db.insert(auditLog).values({ ...row, id: row.id ?? randomUUID(), job_id }).onConflictDoNothing();

export const patchInput = z.strictObject({
  id: id.optional(),
  key: z.string().optional(),
  /** What the row must still hold, null included, and what it must no longer. */
  expect: compared.optional(),
  differs: compared.optional(),
  is: z.array(flag).optional(),
  set: valuesOf<JobPatch>(SETTABLE),
  /** A change inside merge_decision that leaves the rest of it as it is. */
  decision: z.union([z.strictObject({ comments: z.record(z.string(), z.string().optional()) }), z.strictObject({ drop: z.literal("merging") })]).optional(),
  /** Written with the change, and only if it lands. */
  audit: auditInput.optional(),
});

const same = (values: Values | undefined) => Object.entries(values ?? {}).filter(([, v]) => v !== undefined).map(([c, v]) => sql`${columns[c as Column]} is not distinct from ${v}`);

/** One compare-and-set on a job; null when the row is out of reach or no longer what the runner expects. */
export async function patchJob({ db, me }: Ctx, p: z.output<typeof patchInput>): Promise<JobRow | null> {
  if (!p.id && !p.key) throw new Refusal("name the job to change");
  if (p.set.machine_id && p.set.machine_id !== me) throw new Refusal("a job can't be given to another machine");
  const decision = p.decision && ("drop" in p.decision ? sql`${jobs.merge_decision} - 'merging'` : sql`jsonb_set(${jobs.merge_decision}, '{comments}', ${JSON.stringify(p.decision.comments)}::jsonb)`);
  return db.transaction(async (tx) => {
    const [row] = await tx
      .update(jobs)
      .set({ ...p.set, ...(decision && { merge_decision: decision }) })
      .where(
        and(
          writable(me),
          p.id ? eq(jobs.id, p.id) : undefined,
          p.key ? eq(jobs.key, p.key) : undefined,
          ...same(p.expect),
          ...Object.entries(p.differs ?? {}).map(([c, v]) => sql`${columns[c as Column]} is distinct from ${v}`),
          ...flagged(p.is),
        ),
      )
      .returning();
    if (row && p.audit) await writeAudit(tx, row.id, p.audit);
    return row ?? null;
  });
}

/** The job as the machine may read it, or null. */
export async function readJob({ db, me }: Ctx, jobId: JobId): Promise<JobRow | null> {
  const [row] = await db.select().from(jobs).where(and(eq(jobs.id, jobId), visible(me)));
  return row ?? null;
}

/** The job as the machine may change it; refused when it is out of reach. */
export async function heldJob({ db, me }: Ctx, jobId: JobId): Promise<JobRow> {
  const [row] = await db.select().from(jobs).where(and(eq(jobs.id, jobId), writable(me)));
  if (!row) throw new Refusal(`This machine can't change job ${jobId}.`);
  return row;
}

/** This machine's working jobs, each with the last event of its current attempt: an earlier attempt's thread must not keep a retry looking alive. */
export const workingJobs = ({ db, me }: Ctx) =>
  db
    .select({
      job: jobs,
      lastEventAt: sql<Date | null>`(select max(${runs.last_event_at}) from ${runs} where ${runs.job_key} = ${jobs.key} and ${runs.branch} = ${attemptBranchSql})`.mapWith((v: string | null) => (v ? new Date(v) : null)),
    })
    .from(jobs)
    .where(and(eq(jobs.machine_id, me), inArray(jobs.stage, [...IN_FLIGHT]), or(isNotNull(jobs.t3_thread_id), isNotNull(jobs.session_id))));

export async function jobsInFlight({ db, me }: Ctx): Promise<number> {
  const [row] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(jobs)
    .where(and(eq(jobs.machine_id, me), or(inArray(jobs.stage, [...IN_FLIGHT]), stoppingSql)));
  return row!.count;
}

export const launchable = ({ db, me }: Ctx): Promise<JobRow[]> =>
  db
    .select()
    .from(jobs)
    .where(
      and(
        // A waiting job whose thread died and whose question was answered relaunches too.
        or(eq(jobs.stage, "queued"), and(eq(jobs.stage, "waiting"), isNotNull(jobs.resume_context))),
        isNull(jobs.t3_thread_id),
        isNull(jobs.session_id),
        isNull(jobs.machine_id),
        runnable(me),
        // An earlier attempt's sandbox still holds its login until teardown hands it back.
        isNull(jobs.sandbox_id),
        isNull(jobs.sandbox_snapshot),
        isNull(jobs.codex_slot),
      ),
    )
    .orderBy(asc(jobs.claimed_at), asc(jobs.key));

export const claimLaunchInput = z.strictObject({
  key: z.string(),
  marker: z.string().min(1),
  repos: strings,
  maxInFlight: z.number().int(),
  harness: z.strictObject({ provider: z.string(), model: z.string() }).optional(),
  where: z.strictObject({ execution: executionSchema, ticket: z.custom<TicketRecord | null>((v) => typeof v === "object"), base: z.string().optional(), playbooks: z.string().optional(), quiet: z.partialRecord(z.enum(STAGES), z.number()).nullish() }).optional(),
});

/**
 * Marks a queued job as being launched by the machine, as one compare-and-set. The capacity count is
 * read in the same statement, which holds because one machine runs one runner and its launches run
 * one at a time.
 */
export async function claimLaunch({ db, me }: Ctx, { key, marker, repos, maxInFlight, harness, where }: z.output<typeof claimLaunchInput>): Promise<boolean> {
  if (repos.length === 0) return false;
  const working = sql.join(IN_FLIGHT.map((stage) => sql`${stage}`), sql`, `);
  const claimed = await db
    .update(jobs)
    .set({
      t3_thread_id: marker,
      machine_id: me,
      ...(harness && { provider: harness.provider, model: harness.model }),
      ...(where && { execution: where.execution, ticket_overrides: where.ticket, base_branch: where.base ?? null, playbook_version: where.playbooks ?? null, quiet_minutes: where.quiet ?? null }),
    })
    .where(
      and(
        eq(jobs.key, key),
        isNull(jobs.t3_thread_id),
        isNull(jobs.session_id),
        isNull(jobs.machine_id),
        runnable(me),
        inArray(jobs.repo, [...repos]),
        sql`(select count(*) from jobs held where held.machine_id = ${me} and (held.stage in (${working}) or ${heldStoppingSql})) < ${jobLimit(me, maxInFlight)}`,
      ),
    )
    .returning({ key: jobs.key });
  return claimed.length > 0;
}

export const uniqueViolation = (error: unknown): boolean =>
  (error as { code?: string })?.code === "23505" || (error instanceof Error && error.cause !== undefined && uniqueViolation(error.cause));

/** Which of these login slots a job or an onboarding run holds; see codex_slot_leases in db/schema.ts. */
export async function leasedSlots(db: Db, slots: readonly string[]): Promise<string[]> {
  if (slots.length === 0) return [];
  return (await db.select({ slot: codexSlotLeases.slot }).from(codexSlotLeases).where(inArray(codexSlotLeases.slot, [...slots]))).map((r) => r.slot);
}

/** A lease's holder writes it with the lease; one this old that no holder records is an orphan. */
export const ORPHAN_LEASE_MS = 10 * 60_000;

/** Releases leases no job's codex_slot and no onboarding run's slot records. */
export function releaseOrphanLeases(db: Db, now: Date) {
  const l = codexSlotLeases;
  return db
    .delete(l)
    .where(
      and(
        sql`${l.leased_at} < ${new Date(now.getTime() - ORPHAN_LEASE_MS).toISOString()}::timestamptz`,
        or(
          and(eq(l.holder_kind, "job"), sql`not exists (select 1 from ${jobs} where ${jobs.id} = ${l.holder_id} and ${jobs.codex_slot} = ${l.slot})`),
          and(
            eq(l.holder_kind, "onboarding"),
            sql`not exists (select 1 from ${repoSettings} where ${repoSettings.repo} = ${l.holder_id} and ${repoSettings.onboarding_detail}->'run'->>'slot' = ${l.slot})`,
          ),
        ),
      ),
    )
    .returning({ slot: l.slot, kind: l.holder_kind, holder: l.holder_id });
}

export const leaseSlotInput = z.strictObject({ key: z.string(), expect: compared.optional(), slots: strings });

/**
 * Leases a free login slot to the job. Setting codex_slot takes the slot's row in codex_slot_leases,
 * so the lease is atomic against jobs and onboarding runs alike: a slot taken in between fails the
 * write and the next free one is tried. Null when every slot is held or the row no longer matches.
 */
export async function leaseSlot({ db, me }: Ctx, { key, expect, slots }: z.output<typeof leaseSlotInput>): Promise<string | null> {
  const held = await leasedSlots(db, slots);
  for (const slot of slots.filter((s) => !held.includes(s))) {
    try {
      const leased = await db
        .update(jobs)
        .set({ codex_slot: slot })
        .where(and(writable(me), eq(jobs.key, key), ...same(expect), isNull(jobs.codex_slot)))
        .returning({ key: jobs.key });
      return leased.length > 0 ? slot : null;
    } catch (error) {
      if (!uniqueViolation(error)) throw error;
    }
  }
  return null;
}

export const advanceStopInput = z.strictObject({ id, from: z.custom<StopRecord>((v) => typeof v === "object" && v !== null), next: z.custom<StopRecord>((v) => typeof v === "object" && v !== null) });

/** Writes `next` if the stored record is still `from`; false when another pass moved it first. */
export async function advanceStop({ db, me }: Ctx, { id: jobId, from, next }: z.output<typeof advanceStopInput>): Promise<boolean> {
  const moved = await db
    .update(jobs)
    .set({ stop: stopSchema.parse(next) })
    .where(
      and(
        eq(jobs.id, jobId),
        writable(me),
        sql`${jobs.stop}->>'state' = ${from.state}`,
        sql`${jobs.stop}->>'requestedAt' = ${from.requestedAt}`,
        sql`${jobs.stop}->>'checkedAt' is not distinct from ${from.checkedAt}`,
        sql`${jobs.stop}->>'thread' is not distinct from ${from.thread}`,
        sql`coalesce((${jobs.stop}->>'retries')::int, 0) = ${from.retries}`,
      ),
    )
    .returning({ key: jobs.key });
  return moved.length > 0;
}

export const feedbackInput = z.strictObject({ id, feedback: z.string().min(1), stage: z.custom<JobRow["stage"]>((v) => typeof v === "string") });

/** Marks the feedback as handed to the thread, once; false when it was already, or the job moved on. */
export async function claimFeedback({ db, me }: Ctx, { id: jobId, feedback, stage }: z.output<typeof feedbackInput>): Promise<boolean> {
  const claimed = await db
    .update(jobs)
    .set({ delivered_feedback_ids: sql`${jobs.delivered_feedback_ids} || ${JSON.stringify([feedback])}::jsonb`, updated_at: new Date() })
    .where(and(eq(jobs.id, jobId), writable(me), eq(jobs.stage, stage), sql`not (${jobs.delivered_feedback_ids} ? ${feedback})`))
    .returning({ key: jobs.key });
  return claimed.length > 0;
}

export const releaseFeedback = async ({ db, me }: Ctx, { id: jobId, feedback }: { id: JobId; feedback: string }): Promise<void> =>
  void (await db.update(jobs).set({ delivered_feedback_ids: sql`${jobs.delivered_feedback_ids} - ${feedback}` }).where(and(eq(jobs.id, jobId), writable(me))));

export const fixInput = z.strictObject({ id, head: z.string().min(1), why: z.array(z.string().max(200)).max(10) });

/**
 * Records a send-back for a head that isn't green and returns its number, or null when the head had
 * one, the job left pr or its repo allows no more. One statement, so two passes never both get it.
 */
export async function claimFix({ db, me }: Ctx, { id: jobId, head, why }: z.output<typeof fixInput>): Promise<number | null> {
  const round: FixRound = { head, at: new Date().toISOString(), why };
  const allowed = sql`(select ${repoSettings.fix_rounds} from ${repoSettings} where ${repoSettings.repo} = ${jobs.repo})`;
  const [claimed] = await db
    .update(jobs)
    .set({ fix_rounds: sql`${jobs.fix_rounds} || ${JSON.stringify([round])}::jsonb`, updated_at: new Date() })
    .where(and(eq(jobs.id, jobId), writable(me), eq(jobs.stage, "pr"), sql`not ${jobs.fix_rounds} @> ${JSON.stringify([{ head }])}::jsonb`, sql`jsonb_array_length(${jobs.fix_rounds}) < ${allowed}`))
    .returning({ rounds: jobs.fix_rounds });
  return claimed ? claimed.rounds.length : null;
}

/** Takes the round back when the message never reached the thread. */
export const releaseFix = async ({ db, me }: Ctx, { id: jobId, head }: { id: JobId; head: string }): Promise<void> =>
  void (await db
    .update(jobs)
    .set({ fix_rounds: sql`coalesce((select jsonb_agg(r) from jsonb_array_elements(${jobs.fix_rounds}) r where r->>'head' <> ${head}), '[]'::jsonb)` })
    .where(and(eq(jobs.id, jobId), writable(me))));

export type JobState = Pick<JobRow, "key" | "attempt" | "stage" | "stage_at" | "claimed_at">;

/** What cleanup needs of every job the machine may read, and only the keys of the rest, whose branches it must leave alone. */
export async function jobStates({ db, me }: Ctx): Promise<{ jobs: JobState[]; elsewhere: string[] }> {
  const { key, attempt, stage, stage_at, claimed_at } = columns;
  const rows = await db.select({ key, attempt, stage, stage_at, claimed_at, seen: sql<boolean>`${visible(me)}` }).from(jobs);
  return { jobs: rows.flatMap(({ seen, ...job }) => (seen ? [job] : [])), elsewhere: rows.filter((r) => !r.seen).map((r) => r.key) };
}

/** Of these sandboxes, the ones a job points at, whoever's it is: a reap must not end one that is in use. */
export async function ownedSandboxes(db: Db, ids: readonly string[]): Promise<string[]> {
  if (ids.length === 0) return [];
  const rows = await db.select({ sandbox: jobs.sandbox_id }).from(jobs).where(inArray(jobs.sandbox_id, [...ids]));
  return rows.map((r) => r.sandbox!);
}
