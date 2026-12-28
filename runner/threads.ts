import { z } from "zod";
import { bindingOf } from "../lib/binding";
import { interruptJobRun, isBoxRef, readJobRun, sendToJobRun } from "../lib/box-job";
import { HostGoneError, type JobHost } from "../lib/host";
import type { ThreadState } from "../lib/watchdog";
import { interruptThread, listSubagents, sendMessage, showThread as showCli, type InterruptOutcome, type SubagentThread } from "../lib/t3-client";

/** What `t3 thread show` says about a thread: its state, the status of its last run, and its last assistant message. */
export type ThreadRead = { state: ThreadState; status: string | null; lastMessage: string | null };

/** The thread as a stop sees it: whether a run is active, and the project its subagent threads are listed under. */
export type ThreadActivity = { state: ThreadState; activeRunId: string | null; projectId: string | null };

export type { InterruptOutcome, SubagentThread };

/** Run statuses that are not over; a subagent thread in one of them still works or waits. */
export const ACTIVE_RUN_STATUSES = ["preparing", "queued", "starting", "running", "waiting"];

const GONE: ThreadRead = { state: "gone", status: null, lastMessage: null };

const shown = z.object({
  thread: z.object({
    archived: z.boolean(),
    worktreePath: z.string().nullable(),
    activeRunId: z.string().nullable(),
    status: z.string().nullish().catch(null),
    projectId: z.string().nullish().catch(null),
  }),
  messages: z.array(z.unknown()).nullish().catch(null),
});

/** Gone means T3 no longer has the thread, it is archived, or its worktree left the disk. */
async function showThread(threadId: string | null, host: JobHost): Promise<{ read: ThreadRead; activity: ThreadActivity }> {
  const gone: { read: ThreadRead; activity: ThreadActivity } = { read: GONE, activity: { state: "gone", activeRunId: null, projectId: null } };
  if (!threadId) return gone;
  // A launch in progress; the runner records the real id or clears the marker.
  if (bindingOf(threadId) === "pending") return { read: { state: "running", status: null, lastMessage: null }, activity: { state: "running", activeRunId: null, projectId: null } };
  if (isBoxRef(threadId)) return showBoxRun(host);
  let raw: unknown;
  try {
    raw = await showCli(host, threadId);
  } catch (error) {
    if (error instanceof HostGoneError) return gone;
    // Only T3 saying the thread is gone counts as gone; a timeout or crash must not start a second thread.
    const output = String((error as { stdout?: string }).stdout ?? "") + String((error as { stderr?: string }).stderr ?? "");
    if (output.includes("no longer available")) return gone;
    throw error;
  }
  const { thread, messages } = shown.parse(raw);
  const state = thread.activeRunId ? "running" : "stopped";
  // An archived thread or a deleted worktree can still have a run going, so a stop looks at the run itself.
  const activity: ThreadActivity = { state, activeRunId: thread.activeRunId, projectId: thread.projectId ?? null };
  if (thread.archived || (thread.worktreePath !== null && !(await host.exists(thread.worktreePath)))) return { read: GONE, activity };
  const assistant = z.object({ role: z.literal("assistant"), text: z.string() });
  const lastMessage = (messages ?? []).flatMap((m) => {
    const parsed = assistant.safeParse(m);
    return parsed.success ? [parsed.data.text] : [];
  }).at(-1) ?? null;
  return { read: { state, status: thread.status ?? null, lastMessage }, activity };
}

/** A Box job's thread is its one background run; a box that is gone is a gone thread. */
async function showBoxRun(host: JobHost): Promise<{ read: ThreadRead; activity: ThreadActivity }> {
  let run: Awaited<ReturnType<typeof readJobRun>>;
  try {
    run = await readJobRun(host);
  } catch (error) {
    if (error instanceof HostGoneError) return { read: GONE, activity: { state: "gone", activeRunId: null, projectId: null } };
    throw error;
  }
  // No subagent threads to list, so the project is a placeholder that is never looked up.
  return {
    read: run,
    activity: { state: run.state, activeRunId: run.state === "running" ? "box" : null, projectId: "box" },
  };
}

/** How the runner reads and talks to a job's thread, a T3 thread or a Box's run; regressions replace any of them. */
export const threads = {
  read: async (threadId: string | null, host: JobHost) => (await showThread(threadId, host)).read,
  activity: async (threadId: string | null, host: JobHost) => (await showThread(threadId, host)).activity,
  state: async (threadId: string | null, host: JobHost) => (await threads.read(threadId, host)).state,
  send: (threadId: string, message: string, host: JobHost) => (isBoxRef(threadId) ? sendToJobRun(host, message) : sendMessage(host, threadId, message)),
  subagents: async (threadId: string, projectId: string, host: JobHost): Promise<SubagentThread[]> => (isBoxRef(threadId) ? [] : listSubagents(host, threadId, projectId)),
  interrupt: async (threadId: string, requestId: string, reason: string, host: JobHost): Promise<InterruptOutcome> => {
    if (!isBoxRef(threadId)) return interruptThread(host, threadId, requestId, reason);
    const { state } = await readJobRun(host);
    if (state !== "running") return { kind: "idle" };
    await interruptJobRun(host);
    return { kind: "requested" };
  },
};
