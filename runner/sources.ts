import { join } from "node:path";
import type { Reported } from "../lib/runner-api/board";
import type { InputOf } from "../lib/runner-api/ops";
import { ATTACHMENTS_DIR, boardRuntime, linearRuntime, saveImages, SOURCES } from "../lib/sources";
import type { Job, SourceAdapter } from "../lib/sources/types";
import { taskImages } from "../lib/tasks";
import { api } from "./api";

// The sources on a runner. Linear is reached from here with the runner's own key, and only what its
// adapter keeps on a job goes through the panel. The Board is the factory's database, so all of it does.

type BoardJob = Job<"board">;

const about = (job: BoardJob): { id: BoardJob["id"]; reported: Reported } => ({
  id: job.id,
  reported: {
    attempt: job.attempt,
    stage_summary: job.stage_summary,
    question: job.question,
    pr_url: job.pr_url,
    stage_event_id: job.stage_event_id,
    delivered_reply_ids: job.delivered_reply_ids,
  },
});
const tell = async (job: BoardJob, what: InputOf<"board.tell">["what"]) => void (await api("board.tell", { ...about(job), what }));

const remoteBoard: Partial<SourceAdapter<"board">> = {
  ready: async () => (await api("board.ready")) as Awaited<ReturnType<SourceAdapter<"board">["ready"]>>,
  announceClaim: (job) => tell(job, { kind: "claimed" }),
  async writeBack(job, { stage, eventId }) {
    const { written, close } = await api("board.writeBack", { ...about(job), stage, eventId });
    // Last, so GitHub being down holds back nothing on the Board; the write-back is then tried again.
    if (close) await boardRuntime.closeIssue(close.repo, close.number);
    return written;
  },
  replies: (job) => api("board.replies", about(job)),
  acknowledgeReplies: (job, replyIds) => tell(job, { kind: "answered", replyIds: [...replyIds] }),
  async stopWanted(open) {
    const reasons = new Map((await api("board.stops", open.map((j) => j.id))).map((s) => [s.id as string, s.reason]));
    return open.flatMap((job) => (reasons.has(job.id) ? [{ job, reason: reasons.get(job.id)! }] : []));
  },
  confirmStop: (externalId) => api("board.stop", externalId),
  note: (job, key, body) => tell(job, { kind: "note", key, body }),
  labels: (job) => api("board.tags", job.id),
  reopen: (job) => tell(job, { kind: "reopen" }),
  requeue: (job) => tell(job, { kind: "requeue" }),
  localizeImages: (job, text) =>
    saveImages(text, {
      pattern: taskImages(),
      dir: join(ATTACHMENTS_DIR, job.key),
      async load(link) {
        const image = await api("board.image", { key: job.key, image: link.slice(link.lastIndexOf("/") + 1) });
        if (!image) throw new Error("the Board has no such image");
        return image;
      },
    }),
};

Object.assign(SOURCES.board, remoteBoard);

linearRuntime.store = async () => ({
  comment: async (job, comment) => void (await api("linear.comment", { id: job.id, comment })),
  state: async (job, state, at) => void (await api("linear.state", { id: job.id, state, at })),
});
