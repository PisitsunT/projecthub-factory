import { and, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { jobs, repoSettings, taskComments, taskImages, tasks, type JobRow } from "../../db/schema";
import { createBoardAdapter, parseJob } from "../sources";
import type { JobId } from "../sources/shapes";
import type { Job, ResumePlan, StopCheck } from "../sources/types";
import { taskImagePath, taskRepo } from "../tasks";
import { heldJob, id, readJob } from "./jobs";
import { Refusal, visible, type Ctx, type Db } from "./scope";

// The Board adapter for a runner, whose tasks are in the factory's own database. It runs here on the
// job as stored; the runner sends only what it is reporting, which may be a stage the job has left.

/**
 * The tasks of a repo that carry a tag. They are filed under its registered name, but the panel's
 * form saves its label instead, so each is looked up the way the claim routes it.
 */
export async function taggedFor(db: Db, repo: string, tag: string) {
  const registry = await db.select({ repo: repoSettings.repo, display_name: repoSettings.display_name, enabled: repoSettings.enabled, is_default: repoSettings.is_default }).from(repoSettings);
  const tagged = await db.select({ id: tasks.id, overrides: tasks.overrides }).from(tasks).where(sql`${tasks.tags} @> ${JSON.stringify([tag])}::jsonb`);
  return inArray(tasks.id, tagged.filter((t) => taskRepo(t, registry) === repo).map((t) => t.id));
}

const reported = z.strictObject({
  attempt: z.number().int(),
  stage_summary: z.string().nullable(),
  question: z.string().nullable(),
  pr_url: z.string().nullable(),
  stage_event_id: z.string().nullable(),
  delivered_reply_ids: z.array(z.string()),
});
export type Reported = z.input<typeof reported>;
const about = { id, reported };

type BoardJob = Job<"board">;
const asBoard = (row: JobRow, over: Reported): BoardJob => {
  const job = parseJob({ ...row, ...over });
  if (job.source !== "board") throw new Refusal(`${row.key} is not a Board task.`);
  return job as BoardJob;
};

export const tellInput = z.strictObject({
  ...about,
  what: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("claimed") }),
    z.strictObject({ kind: z.literal("answered"), replyIds: z.array(z.string()) }),
    z.strictObject({ kind: z.literal("note"), key: z.string(), body: z.string() }),
    z.strictObject({ kind: z.literal("reopen") }),
    z.strictObject({ kind: z.literal("requeue") }),
  ]),
});

export async function tellBoard(ctx: Ctx, { id: jobId, reported: over, what }: z.output<typeof tellInput>): Promise<void> {
  const board = createBoardAdapter(() => ctx.db);
  const job = asBoard(await heldJob(ctx, jobId), over);
  switch (what.kind) {
    case "claimed":
      return board.announceClaim(job);
    case "answered":
      return board.acknowledgeReplies(job, what.replyIds);
    case "note":
      return board.note(job, what.key, what.body);
    case "reopen":
      return board.reopen(job);
    case "requeue":
      return board.requeue(job);
  }
}

export const writeBackInput = z.strictObject({ ...about, stage: z.custom<JobRow["stage"]>((v) => typeof v === "string"), eventId: z.string() });
type Issue = { repo: string; number: number };

/** The GitHub issue a merged task came from is the runner's to close, which holds the App's key. */
export async function writeBackTask(ctx: Ctx, { id: jobId, reported: over, stage, eventId }: z.output<typeof writeBackInput>): Promise<{ written: boolean; close: Issue | null }> {
  let close: Issue | null = null;
  const board = createBoardAdapter(
    () => ctx.db,
    async (repo, number) => void (close = { repo, number }),
  );
  const written = await board.writeBack(asBoard(await heldJob(ctx, jobId), over), { stage, eventId });
  return { written, close };
}

const readable = async (ctx: Ctx, jobId: JobId) => {
  const row = await readJob(ctx, jobId);
  if (!row) throw new Refusal(`This machine can't read job ${jobId}.`);
  return row;
};

export const jobInput = z.strictObject(about);
export const taskReplies = async (ctx: Ctx, input: z.output<typeof jobInput>): Promise<ResumePlan> => createBoardAdapter(() => ctx.db).replies(asBoard(await readable(ctx, input.id), input.reported));

export async function taskTags({ db, me }: Ctx, jobId: JobId): Promise<string[]> {
  const [task] = await db
    .select({ tags: tasks.tags })
    .from(tasks)
    .innerJoin(jobs, and(eq(jobs.source, "board"), eq(jobs.external_id, tasks.id)))
    .where(and(eq(jobs.id, jobId), visible(me)));
  return task?.tags ?? [];
}

/** Of these jobs, the ones the Board says should stop, with why. */
export async function taskStops({ db, me }: Ctx, ids: readonly JobId[]): Promise<{ id: JobId; reason: string }[]> {
  if (ids.length === 0) return [];
  const rows = await db.select().from(jobs).where(and(inArray(jobs.id, [...ids]), visible(me)));
  const open = rows.map(parseJob).filter((j): j is BoardJob => j.source === "board");
  return open.length === 0 ? [] : (await createBoardAdapter(() => db).stopWanted(open)).map(({ job, reason }) => ({ id: job.id, reason }));
}

export async function taskStop(ctx: Ctx, externalId: string): Promise<StopCheck> {
  // Only for a job in reach: whether some other task was canceled is not this machine's to know.
  if (!(await readJob(ctx, `board:${externalId}`))) return { stop: false };
  return createBoardAdapter(() => ctx.db).confirmStop(externalId, "");
}

export const imageInput = z.strictObject({ key: z.string(), image: z.uuid() });

/** An image a job's task or its comments embed, and only for that job. */
export async function taskImage({ db, me }: Ctx, { key, image }: z.output<typeof imageInput>): Promise<{ contentType: string; bytes: Uint8Array } | null> {
  const path = taskImagePath(image);
  const embeds = (text: unknown) => sql`strpos(coalesce(${text}, ''), ${path}) > 0`;
  const [job] = await db
    .select({ id: jobs.id })
    .from(jobs)
    .where(
      and(
        eq(jobs.key, key),
        eq(jobs.source, "board"),
        visible(me),
        sql`(${embeds(jobs.description)} or ${embeds(jobs.answer)} or ${embeds(jobs.resume_context)} or ${embeds(sql`${jobs.attempt_note}->>'text'`)} or exists (select 1 from ${taskComments} where ${taskComments.task_id} = ${jobs.external_id} and ${embeds(taskComments.body)}))`,
      ),
    );
  if (!job) return null;
  const [found] = await db.select().from(taskImages).where(eq(taskImages.id, image));
  return found ? { contentType: found.content_type, bytes: found.bytes } : null;
}
