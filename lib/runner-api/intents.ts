import { and, asc, eq, inArray, isNull, like, lt, or, sql } from "drizzle-orm";
import { z } from "zod";
import { intentReceipts, intents, jobs, type IntentKind, type IntentRow, type JobRow } from "../../db/schema";
import { attemptBranch, parseBranch } from "../factory";
import { ONLINE_WINDOW_MS } from "../machine";
import { PAIRING_TTL_MINUTES, type PairingResult } from "../t3-pairing";
import { id as jobIdInput, readJob } from "./jobs";
import { intentInReach, type Ctx } from "./scope";

// Which machine acts on an intent. A job belongs to the machine in jobs.machine_id: only that
// machine can reach its T3 thread, its worktree and its transcripts.
//
//   any        one machine, whichever leases it first; a claim ends in claimLaunch's compare-and-set
//   owner      the job's machine; a job no machine holds yet goes to any machine
//   broadcast  every machine once, each recording its own intent_receipts row
//   slack      one machine with a Slack token; the others leave it alone
export const INTENT_ROUTES = {
  claim: "any",
  stop: "owner",
  answer: "owner",
  merged: "owner",
  recheck_conflicts: "broadcast",
  open_t3: "owner",
  approve_merge: "owner",
  request_changes: "owner",
  close_job: "owner",
  onboard_repo: "any",
  rebuild_repo_image: "any",
  repo_push: "any",
  retry_stop: "owner",
  retry_job: "any",
  slack_test: "slack",
} as const satisfies Record<IntentKind, "any" | "owner" | "broadcast" | "slack">;

const OWNERS = (Object.keys(INTENT_ROUTES) as IntentKind[]).filter((kind) => INTENT_ROUTES[kind] === "owner");
/** Not one for the machine that holds its job, when that is another. */
const mineToAct = (me: string) =>
  or(sql`${intents.kind} not in (${sql.join(OWNERS.map((k) => sql`${k}`), sql`, `)})`, sql`not exists (select 1 from ${jobs} where ${jobs.id} = ${intents.job_id} and ${jobs.machine_id} <> ${me})`)!;

export type OpenIntent = { intent: IntentRow; owner: string | null; target: string | null };

export function openIntents({ db, me }: Ctx): Promise<OpenIntent[]> {
  // A retry of someone's job waits for their own machine as it does for one the job is pinned to.
  const own = sql<string | null>`(select m.id from machines m where m.person = ${jobs.person} order by m.last_seen_at desc limit 1)`;
  return db
    .select({ intent: intents, owner: jobs.machine_id, target: sql<string | null>`coalesce(${jobs.target_machine_id}, ${own})` })
    .from(intents)
    .leftJoin(jobs, eq(jobs.id, intents.job_id))
    .where(and(isNull(intents.handled_at), intentInReach(me)))
    .orderBy(asc(intents.created_at));
}

/**
 * Longer than the runner queue's step timeout, so a step the queue gave up on but that still runs
 * cannot be started again while it holds the lease. The timer redoes every intent's work, so a
 * crashed runner's intent waiting out its lease delays nothing that matters.
 */
export const LEASE_MINUTES = 10;
/** A broadcast stays open this long for machines that were offline when it arrived. */
const BROADCAST_MINUTES = 10;

const broadcast = inArray(intents.kind, (Object.keys(INTENT_ROUTES) as IntentKind[]).filter((kind) => INTENT_ROUTES[kind] === "broadcast"));

/** Takes an open intent for the machine. A lease that ran out belongs to a runner that crashed or hung. */
export async function leaseIntent({ db, me }: Ctx, intent: string): Promise<boolean> {
  const leased = await db
    .update(intents)
    .set({ leased_by: me, lease_until: sql`now() + make_interval(mins => ${LEASE_MINUTES})` })
    .where(and(eq(intents.id, intent), isNull(intents.handled_at), or(isNull(intents.leased_by), lt(intents.lease_until, sql`now()`)), intentInReach(me), mineToAct(me)))
    .returning({ id: intents.id });
  return leased.length > 0;
}

export const finishInput = z.strictObject({ id: z.string(), attempts: z.number().int(), handled_at: z.date().nullable(), retry_at: z.date().nullable(), result: z.string().max(2000), keep: z.boolean() });

/** Records how the machine's leased intent went and gives the lease back. */
export async function finishIntent({ db, me }: Ctx, { id, keep, ...result }: z.output<typeof finishInput>): Promise<void> {
  await db
    .update(intents)
    // A retry may go to any machine the route allows; a handled intent keeps the one that handled it.
    .set({ ...result, leased_by: keep ? me : null, lease_until: null })
    .where(and(eq(intents.id, id), eq(intents.leased_by, me), isNull(intents.handled_at)));
}

/** Records that the machine took a broadcast; false when it already had. */
export async function receiptIntent({ db, me }: Ctx, intent: string): Promise<boolean> {
  const inserted = await db.insert(intentReceipts).values({ intent_id: intent, machine_id: me, handled_at: new Date() }).onConflictDoNothing().returning({ id: intentReceipts.intent_id });
  return inserted.length > 0;
}

export async function recordReceipt({ db, me }: Ctx, intent: string, result: string): Promise<void> {
  await db.update(intentReceipts).set({ result }).where(and(eq(intentReceipts.intent_id, intent), eq(intentReceipts.machine_id, me)));
}

/** Closes a broadcast once no online machine is missing a receipt, or once it is too old to matter. */
export async function closeBroadcast({ db }: Ctx, intent: string): Promise<void> {
  const receipts = sql`(select count(*) from intent_receipts r where r.intent_id = ${intent})`;
  const missing = sql`exists (
    select 1 from machines m
    where m.last_seen_at > now() - make_interval(secs => ${ONLINE_WINDOW_MS / 1000})
      and not exists (select 1 from intent_receipts r where r.intent_id = ${intent} and r.machine_id = m.id)
  )`;
  await db
    .update(intents)
    .set({ handled_at: new Date(), result: sql`(${receipts})::text || ' receipts'` })
    .where(and(eq(intents.id, intent), broadcast, isNull(intents.handled_at), or(sql`${intents.created_at} < now() - make_interval(mins => ${BROADCAST_MINUTES})`, sql`not ${missing}`)));
}

/** Clears pairing links the panel never took once their token has expired. */
export async function expirePairings({ db }: Ctx): Promise<number> {
  const cleared = await db
    .update(intents)
    .set({ result: JSON.stringify({ cleared: "expired" } satisfies PairingResult) })
    .where(and(eq(intents.kind, "open_t3"), like(intents.result, '%"pairUrl"%'), lt(intents.handled_at, sql`now() - make_interval(mins => ${PAIRING_TTL_MINUTES})`)))
    .returning({ id: intents.id });
  return cleared.length;
}

export const reviewedInput = z.strictObject({ id: z.string(), job_id: jobIdInput.nullable(), pr_url: z.string().nullable(), branch: z.string().optional() });

/**
 * The job a GitHub review is about: by the intent's job, else its PR, else the attempt branch it was
 * left on. The intent then names it, so owner routing sends the retry to the machine that holds it;
 * "elsewhere" is a job out of this machine's reach.
 */
export async function reviewedJob(ctx: Ctx, { id, job_id, pr_url, branch }: z.output<typeof reviewedInput>): Promise<JobRow | "elsewhere" | null> {
  const { db, me } = ctx;
  const key = parseBranch(branch)?.key;
  const columns = { id: jobs.id, key: jobs.key, attempt: jobs.attempt, pr_url: jobs.pr_url };
  const [byId] = job_id ? await db.select(columns).from(jobs).where(eq(jobs.id, job_id)) : [];
  const [byPr] = !byId && pr_url ? await db.select(columns).from(jobs).where(eq(jobs.pr_url, pr_url)) : [];
  const [byBranch] = !byId && !byPr && key ? await db.select(columns).from(jobs).where(eq(jobs.key, key)) : [];
  const job = byId ?? byPr ?? byBranch;
  if (!job) return null;
  // A review on an earlier attempt's PR is not for the attempt at work now.
  if (job.pr_url ? job.pr_url !== pr_url : branch !== undefined && branch !== attemptBranch(job.key, job.attempt)) return null;
  const row = await readJob(ctx, job.id);
  if (job_id !== job.id) await db.update(intents).set({ job_id: job.id }).where(and(eq(intents.id, id), eq(intents.kind, "request_changes"), intentInReach(me)));
  return row ?? "elsewhere";
}
