import { and, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type * as schema from "@/db/schema";
import { intents, jobs, taskComments, tasks, type TaskRow } from "@/db/schema";
import { sameTeam, teamProblems } from "@/lib/agent-team";
import { can, canIn, type SessionUser } from "@/lib/auth/owner";
import { REFUSED } from "@/lib/auth/roles";
import { jobLabels, jobPeople, type NewJobDeps } from "@/lib/new-job";
import { taskEditSchema } from "@/lib/new-job-schema";
import { jobId } from "@/lib/sources/shapes";
import { checkMachine, checkPick, lacksMachine } from "@/lib/machine-owner";
import { scoped, scopeOf } from "@/lib/scope";
import { isStopPending, parseStop, stopNeedsOwner } from "@/lib/stop";
import { claimIntent, TASK_WHOSE } from "@/lib/task-claims";
import { missingToStart, repoProblem } from "@/lib/task-kinds";
import { EDITABLE, FINISHABLE, ownsTask, type TaskStatus } from "@/lib/tasks";
import { overridesOf } from "@/lib/ticket-overrides";

// What the team does to a Board task besides filing it: start, move back, change, mark done, cancel or stop.
// Each checks that the person works in its project and moves the task only from a status that allows it, so a click on a stale
// page changes nothing. A task with a job is also stopped through the runner, by the same stop
// intent a source's webhook records.

export type TaskDeps = {
  db: NodePgDatabase<typeof schema>;
  user: () => Promise<SessionUser | null | undefined>;
  newJob: Pick<NewJobDeps, "harnesses" | "registry" | "people">;
};

export type TaskOutcome = { ok: true; message: string } | { ok: false; message: string };

const refuse = (message: string) => ({ ok: false, message }) as const;
const STALE = "The task changed since this page loaded. Reload and try again.";

type Tx = Parameters<Parameters<TaskDeps["db"]["transaction"]>[0]>[0];

async function move(tx: Tx, id: string, from: readonly TaskStatus[], to: TaskStatus): Promise<TaskRow | undefined> {
  const [moved] = await tx
    .update(tasks)
    .set({ status: to, updated_at: sql`now()` })
    .where(and(eq(tasks.id, id), inArray(tasks.status, [...from])))
    .returning();
  return moved;
}

/** Claim intents nobody took yet, such as those of a pinned machine that is off, are done once the task is no longer theirs. */
const closeClaims = (tx: Tx, id: string) =>
  tx
    .update(intents)
    .set({ handled_at: new Date(), result: "the task changed" })
    .where(and(eq(intents.kind, "claim"), eq(intents.job_id, jobId("board", id)), isNull(intents.handled_at)));

/** Asks for a waiting task's claim again, so the runner takes it as it now is. */
async function reclaim(tx: Tx, task: TaskRow) {
  await closeClaims(tx, task.id);
  await tx.insert(intents).values(await claimIntent(tx, task));
}

/** Whether a runner has the task. It takes the claim's lock first, so a runner either claims the task as it was or as it is once this transaction ends. */
async function runnerHas(tx: Tx, id: string) {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext('projecthub-factory linear-poll'))`);
  const [running] = await tx.select({ id: jobs.id }).from(jobs).where(and(eq(jobs.id, jobId("board", id)), ne(jobs.stage, "failed")));
  return running !== undefined;
}

const RUNNING = "A runner is working on this task. Stop it first.";

/** The task's job, once a runner claimed it. */
const jobOf = async (tx: Tx, id: string) => (await tx.select().from(jobs).where(eq(jobs.id, jobId("board", id))))[0];

/** Someone who can work, with whose tasks they reach. */
async function worker(deps: Pick<TaskDeps, "user">) {
  const user = await deps.user();
  return can(user, "work") ? { user: user!, scope: scopeOf(user)! } : null;
}

type Me = NonNullable<Awaited<ReturnType<typeof worker>>>;

/** The task, locked, for someone who works in its project; one that is gone and one they don't see are refused alike. */
async function lockTask(tx: Tx, id: string, me: Me): Promise<{ ok: true; task: TaskRow } | { ok: false; message: string }> {
  const [task] = await tx.select().from(tasks).where(and(eq(tasks.id, id), scoped(me.scope, TASK_WHOSE))).for("update");
  if (!task) return refuse(STALE);
  return canIn(me.user, "work", task.project) ? { ok: true, task } : refuse(REFUSED.work);
}

/**
 * The backlog task a runner should work now, once it says enough to work from. One nobody has, as an
 * imported issue is, becomes the starter's. A failed one starts again with Retry in the inbox.
 * `machine` pins it to one machine, null to none; left out, it keeps the one it has, unless that is
 * someone's other than the assignee's.
 */
export async function startTask(deps: TaskDeps, id: string, machine?: unknown): Promise<TaskOutcome> {
  const me = await worker(deps);
  if (!me) return refuse(REFUSED.work);
  const chosen = pickSchema.safeParse(machine);
  if (!chosen.success) return refuse("The machine is not valid.");
  const picked = chosen.data;
  const registry = await deps.newJob.registry(me.user);
  return deps.db.transaction(async (tx) => {
    const found = await lockTask(tx, id, me);
    if (!found.ok) return found;
    const asked = found.task;
    if (asked.status !== "backlog") return refuse(STALE);
    const starter = me.user.email.trim().toLowerCase();
    const assignee = asked.assignee ?? starter;
    const problems = [...missingToStart(asked), ...[repoProblem(asked, registry) ?? []].flat()];
    if (problems.length > 0) return refuse(`${asked.key} can't start yet. ${problems.join(" ")}`);
    const pin = await pinOf(picked === undefined ? checkMachine(tx, asked.machine_id, asked.project, [assignee]) : checkPick(tx, picked, starter, assignee, asked.project));
    if (!pin.ok) return pin;
    const { machine_id } = pin;
    const moved = await move(tx, id, ["backlog"], "ready");
    if (!moved) return refuse(STALE);
    if (moved.assignee !== assignee || moved.machine_id !== machine_id) await tx.update(tasks).set({ assignee, machine_id }).where(eq(tasks.id, id));
    await tx.insert(intents).values(await claimIntent(tx, { ...moved, assignee, machine_id }));
    const waits = `${moved.key} is waiting for a runner.${picked === undefined && machine_id !== moved.machine_id ? DROPPED : ""}`;
    return { ok: true, message: !machine_id && (await lacksMachine(tx, assignee, asked.project)) ? `${waits} No machine can take it yet: ${assignee} has none and none is shared.` : waits };
  });
}

const pickSchema = z.string().trim().min(1).nullable().optional();

const DROPPED = " The machine it named is someone else's or another project's, so it no longer waits for that one.";

/** The machine a check settled on, or the refusal it threw. */
const pinOf = (check: Promise<string | null>) =>
  check.then(
    (machine_id) => ({ ok: true, machine_id }) as const,
    (error: unknown) => refuse(error instanceof Error ? error.message : String(error)),
  );

/** Takes back a task no runner started, or one that failed, was canceled or was marked done by hand, so Start can run it again. One claimed at the same moment is stopped by the runner's next look at the Board. */
export async function backlogTask(deps: TaskDeps, id: string): Promise<TaskOutcome> {
  const me = await worker(deps);
  if (!me) return refuse(REFUSED.work);
  return deps.db.transaction(async (tx) => {
    const found = await lockTask(tx, id, me);
    if (!found.ok) return found;
    if (found.task.status === "done" && (await jobOf(tx, id))?.stage === "merged") return refuse(`${found.task.key} was merged. File a new task for what is left.`);
    const task = await move(tx, id, ["ready", "failed", "canceled", "done"], "backlog");
    if (!task) return refuse(STALE);
    await closeClaims(tx, id);
    return { ok: true, message: `${task.key} is back in the backlog.` };
  });
}

/**
 * Marks a task done that someone did without the factory. A run still going is stopped first, on
 * purpose, so this never ends one. What an earlier attempt left in the inbox is dismissed, unless its
 * stop still needs someone. A GitHub issue it came from is left as it is.
 */
export async function finishTask(deps: TaskDeps, id: string): Promise<TaskOutcome> {
  const me = await worker(deps);
  if (!me) return refuse(REFUSED.work);
  return deps.db.transaction(async (tx) => {
    const found = await lockTask(tx, id, me);
    if (!found.ok) return found;
    const job = await jobOf(tx, id);
    if (job && job.stage !== "failed" && job.stage !== "merged") return refuse(`${found.task.key} has a run going. Stop it first.`);
    const task = await move(tx, id, FINISHABLE, "done");
    if (!task) return refuse(STALE);
    await closeClaims(tx, id);
    if (job?.stage === "failed" && !isStopPending(parseStop(job.stop)) && !stopNeedsOwner(job.stop, job.dismissed_at)) {
      await tx.update(jobs).set({ dismissed_at: new Date() }).where(eq(jobs.id, job.id));
    }
    await tx.insert(taskComments).values({ id: `${id}:done:${randomUUID()}`, task_id: id, author: me.user.email, body: "Marked as done." });
    return { ok: true, message: `${task.key} is done.${task.issue_url ? " Its GitHub issue stays open." : ""}` };
  });
}

/** Cancels the task; a job that is still going is stopped, and its pull request stays open. */
export async function cancelTask(deps: TaskDeps, id: string): Promise<TaskOutcome> {
  const me = await worker(deps);
  if (!me) return refuse(REFUSED.work);
  return deps.db.transaction(async (tx) => {
    const found = await lockTask(tx, id, me);
    if (!found.ok) return found;
    const task = await move(tx, id, ["backlog", "ready", "in_progress", "in_review", "failed"], "canceled");
    if (!task) return refuse(STALE);
    await closeClaims(tx, id);
    const job = await jobOf(tx, id);
    const { key } = task;
    if (!job || job.stage === "failed" || job.stage === "merged") return { ok: true, message: `${key} is canceled.` };
    await tx.insert(intents).values({ id: `panel:stop:${id}:${randomUUID()}`, kind: "stop", job_id: job.id, detail: `stopped on the Board by ${me.user.email}`, created_at: new Date() });
    return { ok: true, message: `${key} is canceled and its run is stopping.` };
  });
}

/**
 * Changes what the next attempt works from. A task with a run still going can't change under it. Who
 * has it is its owner's to change (`ownsTask`): assign it, take it back or leave it to nobody.
 */
export async function editTask(deps: TaskDeps, id: string, input: unknown): Promise<TaskOutcome> {
  const me = await worker(deps);
  if (!me) return refuse(REFUSED.work);
  const parsed = taskEditSchema.safeParse(input);
  if (!parsed.success) return refuse(parsed.error.issues[0]?.message ?? "The task is not valid.");
  // Before anything that says more, so someone else's task answers as a missing one does.
  const [kept] = await deps.db.select({ assignee: tasks.assignee, created_by: tasks.created_by, machine_id: tasks.machine_id, project: tasks.project, agent_team: tasks.agent_team }).from(tasks).where(and(eq(tasks.id, id), scoped(me.scope, TASK_WHOSE)));
  if (!kept) return refuse(STALE);
  if (!canIn(me.user, "work", kept.project)) return refuse(REFUSED.work);
  const editor = me.user.email.trim().toLowerCase();
  const labels = await jobLabels(deps.newJob, me.user, parsed.data);
  if (!labels.ok) return refuse(labels.message);
  const { project } = labels;
  // The team the task already has may name a machine that is off now.
  const team = parsed.data.agentTeam;
  if (team && !sameTeam(team, kept.agent_team)) {
    const problems = teamProblems(team, await deps.newJob.harnesses(me.user));
    if (problems.length > 0) return refuse(problems.join(" "));
  }
  const owns = canIn(me.user, "manage", kept.project) || ownsTask(editor, kept.created_by);
  const asked = parsed.data.assignee?.trim().toLowerCase() ?? null;
  if (!owns && asked && asked !== kept.assignee) return refuse("Only whoever filed the task or an owner of its project can change who has it.");
  const assignee = owns ? asked : kept.assignee;
  // Someone who left the project keeps their tasks, so saving one with its assignee unchanged is fine, but not taking it to another project.
  const people = assignee === kept.assignee && project === kept.project ? ({ ok: true } as const) : await jobPeople(deps.newJob, me.user, { assignee: assignee ?? undefined }, project);
  if (!people.ok) return refuse(people.message);
  // A machine it already names may be the assignee's, which the viewer doesn't see, so only another
  // choice is held to theirs. It goes along to a new assignee only when it is shared, and to nobody never.
  const picked = parsed.data.machineId ?? null;
  const pin = await pinOf(picked === kept.machine_id ? checkMachine(deps.db, assignee && picked, project, [assignee]) : checkPick(deps.db, picked, editor, assignee, project));
  if (!pin.ok) return pin;
  const target = pin.machine_id;
  return deps.db.transaction(async (tx) => {
    if (await runnerHas(tx, id)) return refuse(RUNNING);
    const found = await lockTask(tx, id, me);
    if (!found.ok) return found;
    const before = found.task;
    // Someone else assigned, pinned or moved it since `kept` was read, which the checks above went by.
    if (before.assignee !== kept.assignee || before.machine_id !== kept.machine_id || before.project !== kept.project) return refuse(STALE);
    const missing = before.status === "ready" ? missingToStart({ ...parsed.data, done_when: parsed.data.doneWhen }) : [];
    if (missing.length > 0) return refuse(`It is waiting for a runner, so it has to say enough to start. ${missing.join(" ")}`);
    const [task] = await tx
      .update(tasks)
      .set({ title: parsed.data.title, description: parsed.data.description, kind: parsed.data.kind ?? null, done_when: parsed.data.doneWhen || null, agent_team: team ?? null, overrides: overridesOf(labels.labels), assignee, machine_id: target, updated_at: sql`now()` })
      .where(and(eq(tasks.id, id), inArray(tasks.status, [...EDITABLE])))
      .returning();
    if (!task) return refuse(STALE);
    // A retry goes to the machine the job names.
    await tx.update(jobs).set({ target_machine_id: target }).where(and(eq(jobs.id, jobId("board", id)), or(isNull(jobs.machine_id), eq(jobs.stage, "failed"))));
    if (task.status === "ready") await reclaim(tx, task);
    return { ok: true, message: `Saved ${task.key}.${target === picked ? "" : assignee ? DROPPED : " Nobody has it, so it no longer names a machine."}` };
  });
}

/**
 * Takes the edited GitHub issue's new title and description, which lib/issue-intake.ts noted beside the
 * task. `edit` names the version the person saw, so one edited again since is not let in unread.
 */
export async function acceptIssueEdit(deps: TaskDeps, id: string, edit: unknown): Promise<TaskOutcome> {
  const me = await worker(deps);
  if (!me) return refuse(REFUSED.work);
  const seen = z.uuid().safeParse(edit);
  if (!seen.success) return refuse(STALE);
  return deps.db.transaction(async (tx) => {
    const running = await runnerHas(tx, id);
    // Before saying a runner has it, so someone else's task answers as a missing one does.
    const found = await lockTask(tx, id, me);
    if (!found.ok) return found;
    if (running) return refuse(RUNNING);
    const before = found.task;
    if (!EDITABLE.includes(before.status)) return refuse(STALE);
    const pending = before.issue_edit;
    if (pending?.id !== seen.data) return refuse("The GitHub issue changed again since this page loaded. Read the new text first.");
    const missing = before.status === "ready" ? missingToStart({ ...before, description: pending.description }) : [];
    if (missing.length > 0) return refuse(`It is waiting for a runner, so it has to say enough to start. ${missing.join(" ")}`);
    const { title, description, at } = pending;
    const [task] = await tx
      .update(tasks)
      .set({ title, description, issue_text: { title, description, at }, issue_edit: null, updated_at: sql`now()` })
      .where(eq(tasks.id, id))
      .returning();
    if (task!.status === "ready") await reclaim(tx, task!);
    await tx.insert(taskComments).values({ id: `${id}:accepted:${randomUUID()}`, task_id: id, author: me.user.email, body: "Accepted the GitHub issue's new text." });
    return { ok: true, message: `${task!.key} has the issue's new text.` };
  });
}
