import { and, eq, inArray, lt, or, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import { jobs, slackMessages, type JobRow, type SlackMessageRow } from "../../db/schema";
import type { NotifyKind, SlackMessageState } from "../slack";
import { id as jobId, readJob, recentJobs } from "./jobs";
import { foreignJob, Refusal, type Ctx } from "./scope";

/** Messages about jobs the machine may read, or about one that is gone. */
const mine = (me: string): SQL => sql`not ${foreignJob(me, sql`${jobs.id} = ${slackMessages.job_id}`)}`;

/** Forgets messages left posting by a runner that died mid-post, so their event is posted again. */
export const dropStale = async ({ db, me }: Ctx, before: Date): Promise<void> =>
  void (await db.delete(slackMessages).where(and(eq(slackMessages.state, "posting"), lt(slackMessages.created_at, before), mine(me))));

/** Recent jobs for new events, and every job with an open message, however old, to see if it resolved. */
export async function notifiableJobs(ctx: Ctx, cutoff: Date): Promise<JobRow[]> {
  const open = await ctx.db.selectDistinct({ id: slackMessages.job_id }).from(slackMessages).where(eq(slackMessages.state, "open"));
  return recentJobs(ctx, cutoff, open.map((m) => m.id));
}

export const messagesOf = ({ db, me }: Ctx, ids: readonly string[]): Promise<SlackMessageRow[]> =>
  db
    .select()
    .from(slackMessages)
    .where(and(ids.length > 0 ? or(eq(slackMessages.state, "open"), inArray(slackMessages.id, [...ids])) : eq(slackMessages.state, "open"), mine(me)));

export const claimMessageInput = z.strictObject({ id: z.string().min(1), job: jobId, kind: z.custom<NotifyKind>((v) => typeof v === "string"), at: z.date() });

/** Takes an event to post it; false when another runner has. */
export async function claimMessage(ctx: Ctx, { id, job, kind, at }: z.output<typeof claimMessageInput>): Promise<boolean> {
  if (!(await readJob(ctx, job))) throw new Refusal(`This machine can't read job ${job}.`);
  const claimed = await ctx.db
    .insert(slackMessages)
    .values({ id, job_id: job, kind, state: "posting", created_at: at, updated_at: at })
    .onConflictDoNothing()
    .returning({ id: slackMessages.id });
  return claimed.length > 0;
}

export const saveMessageInput = z.strictObject({
  id: z.string(),
  /** Only while the message is still in this state. */
  from: z.custom<SlackMessageState>((v) => typeof v === "string").optional(),
  set: z.strictObject({
    state: z.enum(["open", "resolved"]).optional(),
    channel: z.string().optional(),
    ts: z.string().optional(),
    fingerprint: z.string().optional(),
    resolution: z.string().nullable().optional(),
    resolved_at: z.date().nullable().optional(),
    updated_at: z.date(),
  }),
});
export const saveMessage = async ({ db, me }: Ctx, { id, from, set }: z.output<typeof saveMessageInput>): Promise<void> =>
  void (await db.update(slackMessages).set(set).where(and(eq(slackMessages.id, id), from && eq(slackMessages.state, from), mine(me))));

/** Gives back an event whose post failed. */
export const dropMessage = async ({ db, me }: Ctx, id: string): Promise<void> => void (await db.delete(slackMessages).where(and(eq(slackMessages.id, id), eq(slackMessages.state, "posting"), mine(me))));
