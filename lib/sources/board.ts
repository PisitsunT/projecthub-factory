import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { and, asc, eq, inArray, ne, notInArray, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type * as schema from "../../db/schema";
import { intents, jobs, taskComments, taskImages as images, tasks } from "../../db/schema";
import type { Stage } from "../events";
import type { RepoName } from "../github/app";
import { panelUrl } from "../panel-url";
import { checkMachine, checkPick } from "../machine-owner";
import { claimIntent } from "../task-claims";
import { FACTORY_AUTHOR, issueImages, issueRef, taskBrief, taskImagePath, taskImages, taskPath, type TaskStatus } from "../tasks";
import { NO_OVERRIDES, overridesOf } from "../ticket-overrides";
import { ATTACHMENTS_DIR, saveImages, type LoadedImage } from "./images";
import type { Job as AnyJob, FiledJob, SourceAdapter } from "./types";
import { SourceGoneError } from "./types";

// The Board: work written in the panel and kept in the factory's own database (tasks and
// task_comments), so it needs no outside service. A task is offered to the runners only while it is
// `ready`, which only a person's New job, Start or Retry makes it; see lib/tasks.ts.

type Db = NodePgDatabase<typeof schema>;
type Job = AnyJob<"board">;

/** What the task says when its job enters a stage; a stage without an entry stays on the job. */
const WRITE_BACK: Partial<Record<Stage, { status?: TaskStatus; comment?: (job: Job) => string }>> = {
  pr: { status: "in_review", comment: (j) => [`Pull request ready for review: ${j.pr_url}`, j.stage_summary ?? ""].filter(Boolean).join("\n\n") },
  waiting: { comment: (j) => `Needs an answer before it can continue:\n\n${j.question ?? j.stage_summary}` },
  failed: { status: "failed", comment: (j) => `Attempt ${j.attempt} failed: ${j.stage_summary}` },
  merged: { status: "done" },
};

const STOPPED: Partial<Record<TaskStatus, string>> = {
  canceled: "the task was canceled on the Board",
  backlog: "the task was moved back to the backlog",
  // Only one marked by hand still has a run to stop: a merge ends the job before its task is done.
  done: "the task was marked done on the Board",
};
const DELETED = "the task was deleted from the Board";

/** What the Board asks of GitHub; regressions replace it. Loaded when used, since the panel and ingest bundle this adapter too. */
export const boardRuntime = {
  closeIssue: async (repo: string, number: number) => (await import("../github/issues")).closeIssue(repo as RepoName, number),
  issueImages: async (repo: string, number: number): Promise<(link: string) => Promise<LoadedImage>> => (await import("../github/issue-images")).issueImageLoader(repo as RepoName, number),
};

/** Saves the images a task's text embeds: those `stored` with it and, when it came from a GitHub issue, those GitHub keeps. */
export async function localizeTaskImages(job: Pick<Job, "key" | "source_state">, text: string, stored: (id: string) => Promise<LoadedImage | null>) {
  const issue = job.source_state.issue_url ? issueRef(job.source_state.issue_url) : undefined;
  const fromGitHub = issue && (await boardRuntime.issueImages(issue.repo, issue.number));
  return saveImages(text, {
    pattern: fromGitHub ? issueImages() : taskImages(),
    dir: join(/* turbopackIgnore: true */ ATTACHMENTS_DIR, job.key),
    async load(link) {
      if (fromGitHub && link.startsWith("https:")) return fromGitHub(link);
      const image = await stored(link.slice(link.lastIndexOf("/") + 1));
      if (!image) throw new Error("the Board has no such image");
      return image;
    },
  });
}

/** `closeIssue` ends the GitHub issue a merged task came from; the runner's API hands that to the runner, which holds the App's key. */
export function createBoardAdapter(load: () => Db | Promise<Db>, closeIssue = (repo: string, number: number): Promise<unknown> => boardRuntime.closeIssue(repo, number)): SourceAdapter<"board"> {
  let loaded: Db | undefined;
  const database = async () => (loaded ??= await load());

  const setStatus = async (id: string, status: TaskStatus, from?: ReturnType<typeof and>) =>
    (await database()).update(tasks).set({ status, updated_at: sql`now()` }).where(and(eq(tasks.id, id), from));

  /** One key is one comment, so a replay adds nothing. */
  const comment = async (taskId: string, key: string, body: string) =>
    (await database()).insert(taskComments).values({ id: `${taskId}:${key}`, task_id: taskId, author: FACTORY_AUTHOR, body }).onConflictDoNothing();

  const taskOf = async (id: string) => (await (await database()).select().from(tasks).where(eq(tasks.id, id)))[0];

  return {
    source: "board",

    /**
     * A task whose job is still going, or whose failure has not been written back yet, is not
     * offered: the claim would take the latter for a retry nobody asked for.
     */
    async ready() {
      const db = await database();
      const rows = await db
        .select()
        .from(tasks)
        .where(
          and(
            eq(tasks.status, "ready"),
            sql`not exists (select 1 from ${jobs} where ${jobs.id} = 'board:' || ${tasks.id} and (${jobs.stage} <> 'failed' or ${jobs.synced_event_id} is distinct from ${jobs.stage_event_id}))`,
          ),
        )
        .orderBy(asc(tasks.updated_at), asc(tasks.number));
      return rows.map((t) => ({
        externalId: t.id,
        key: t.key,
        title: t.title,
        url: `${panelUrl()}${taskPath(t.key)}`,
        description: taskBrief(t),
        machineId: t.machine_id,
        person: t.assignee,
        kind: t.kind,
        agentTeam: t.agent_team,
        writeback: { kind: "board" as const, taskId: t.id },
        sourceState: { announced: false, overrides: t.overrides, issue_url: t.issue_url },
      }));
    },

    async announceClaim(job) {
      if (job.source_state.announced) return;
      const db = await database();
      await setStatus(job.external_id, "in_progress", eq(tasks.status, "ready"));
      await comment(job.external_id, `claim:${job.attempt}`, job.attempt > 1 ? `Picked up again (attempt ${job.attempt}).` : "Picked up.");
      await db
        .update(jobs)
        .set({ source_state: sql`jsonb_set(${jobs.source_state}, '{announced}', 'true')`, updated_at: new Date() })
        .where(eq(jobs.id, job.id));
    },

    async writeBack(job, { stage, eventId }) {
      const action = WRITE_BACK[stage];
      if (!action) return false;
      const task = await taskOf(job.external_id);
      if (!task) throw new SourceGoneError(`${job.key} is no longer on the Board`);
      if (action.comment) await comment(job.external_id, `stage:${eventId}`, action.comment(job));
      // A run the owner stopped fails, but its task stays canceled; a merge counts whatever they chose.
      if (action.status) await setStatus(job.external_id, action.status, stage === "merged" ? undefined : ne(tasks.status, "canceled"));
      // Last, so GitHub being down holds back nothing on the Board; the write-back is then tried again.
      const issue = stage === "merged" && task.issue_url ? issueRef(task.issue_url) : undefined;
      if (issue) await closeIssue(issue.repo, issue.number);
      return true;
    },

    /** An answer names the question it was given to, so one left over from an earlier attempt never answers a new question. */
    async replies(job) {
      if (!job.stage_event_id) return { kind: "wait" };
      const db = await database();
      const rows = await db
        .select()
        .from(taskComments)
        .where(
          and(
            eq(taskComments.task_id, job.external_id),
            eq(taskComments.answers, job.stage_event_id),
            job.delivered_reply_ids.length > 0 ? notInArray(taskComments.id, job.delivered_reply_ids) : undefined,
          ),
        )
        .orderBy(asc(taskComments.created_at), asc(taskComments.id));
      if (rows.length === 0) return { kind: "wait" };
      return {
        kind: "resume",
        question: job.question ?? job.stage_summary ?? "",
        replies: rows.map((r) => ({ id: r.id, body: r.body, createdAt: r.created_at.toISOString() })),
        answer: rows.map((r) => r.body.trim()).join("\n\n"),
      };
    },

    async acknowledgeReplies(job, replyIds) {
      await comment(job.external_id, `resume:${replyIds.join(",")}`, "Answer received, resuming.");
    },

    async stopWanted(open) {
      const db = await database();
      const rows = await db
        .select({ id: tasks.id, status: tasks.status })
        .from(tasks)
        .where(inArray(tasks.id, open.map((j) => j.external_id)));
      const status = new Map(rows.map((r) => [r.id, r.status]));
      return open.flatMap((job) => {
        const now = status.get(job.external_id);
        const reason = now === undefined ? DELETED : STOPPED[now];
        return reason ? [{ job, reason }] : [];
      });
    },

    async confirmStop(externalId) {
      const task = await taskOf(externalId);
      return !task || STOPPED[task.status] ? { stop: true, reopen: false } : { stop: false };
    },

    async note(job, key, body) {
      await comment(job.external_id, `note:${key}`, body);
    },

    overrides: (state) => state.overrides ?? NO_OVERRIDES,

    async labels(job) {
      return (await taskOf(job.external_id))?.tags ?? [];
    },

    // Not `ready`: only a person asks for another attempt.
    async reopen(job) {
      await setStatus(job.external_id, "failed", ne(tasks.status, "canceled"));
    },

    async requeue(job) {
      await setStatus(job.external_id, "ready");
    },

    describe: (job) => `Board task ${job.key}`,

    async localizeImages(job, text) {
      const db = await database();
      return localizeTaskImages(job, text, async (id) => {
        const [image] = await db.select().from(images).where(eq(images.id, id));
        return image ? { contentType: image.content_type, bytes: image.bytes } : null;
      });
    },

    async reply(job, requestId, body, by) {
      const db = await database();
      await db.insert(taskComments).values({ id: `${job.external_id}:answer:${requestId}`, task_id: job.external_id, author: by ?? "owner", body, answers: job.stage_event_id }).onConflictDoNothing();
    },

    /** The request id is the task's id, so a double submit or a retry finds the first task. Whoever files it is its assignee unless the draft names another. */
    async file(draft, by): Promise<FiledJob> {
      const db = await database();
      const assignee = (draft.assignee ?? by)?.trim().toLowerCase() ?? null;
      return db.transaction(async (tx) => {
        const [added] = await tx
          .insert(tasks)
          .values({
            id: draft.requestId,
            title: draft.title,
            description: draft.description,
            status: draft.backlog ? "backlog" : "ready",
            kind: draft.kind ?? null,
            done_when: draft.doneWhen || null,
            agent_team: draft.agentTeam ?? null,
            overrides: overridesOf(draft.labels),
            tags: draft.tags ?? [],
            assignee,
            machine_id: draft.machineId ?? null,
            created_by: by ?? FACTORY_AUTHOR,
          })
          .onConflictDoNothing()
          .returning();
        // The insert says which project the task is in; a machine that can't run it takes the insert back.
        if (added) await (by ? checkPick(tx, draft.machineId, by.trim().toLowerCase(), assignee, added.project) : checkMachine(tx, draft.machineId, added.project));
        if (added?.status === "ready") await tx.insert(intents).values(await claimIntent(tx, added));
        const { key } = added ?? (await tx.select().from(tasks).where(eq(tasks.id, draft.requestId)))[0]!;
        return { key, url: `${panelUrl()}${taskPath(key)}` };
      });
    },

    async uploadImage(image) {
      const db = await database();
      const id = randomUUID();
      await db.insert(images).values({ id, filename: image.filename, content_type: image.contentType, bytes: Buffer.from(image.bytes) });
      const alt = image.filename.replace(/[[\]\n]/g, " ").trim() || "image";
      return `![${alt}](${taskImagePath(id)})`;
    },
  };
}

export const board = createBoardAdapter(async () => (await import("../../db/client")).db);
