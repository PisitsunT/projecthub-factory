import { and, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type * as schema from "@/db/schema";
import { intents, jobs, tasks, type TaskRow } from "@/db/schema";
import { can, type SessionUser } from "@/lib/auth/owner";
import { REFUSED } from "@/lib/auth/roles";
import { jobLabels, jobPeople, type NewJobDeps } from "@/lib/new-job";
import { taskEditSchema } from "@/lib/new-job-schema";
import { jobId } from "@/lib/sources/shapes";
import { checkMachine, checkPick, lacksMachine } from "@/lib/machine-owner";
import { scoped, scopeOf, type Scope } from "@/lib/scope";
import { claimIntent, TASK_WHOSE } from "@/lib/task-claims";
import { missingToStart, repoProblem } from "@/lib/task-kinds";
import { EDITABLE, ownsTask, taskKey, type TaskStatus } from "@/lib/tasks";
import { overridesOf } from "@/lib/ticket-overrides";

// What the team does to a Board task besides filing it: start, move back, change, cancel or stop.
// Each checks that the person may work and moves the task only from a status that allows it, so a click on a stale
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

/** Someone who can work, with whose tasks they reach. */
async function worker(deps: Pick<TaskDeps, "user">) {
  const user = await deps.user();
  return can(user, "work") ? { user: user!, scope: scopeOf(user)! } : null;
}

/** The task, locked; undefined for one that is gone and for someone else's, so neither tells them apart. */
async function lockTask(tx: Tx, id: string, scope: Scope): Promise<TaskRow | undefined> {
  const [task] = await tx.select().from(tasks).where(and(eq(tasks.id, id), scoped(scope, TASK_WHOSE))).for("update");
  return task;
}

/**
 * The backlog task a runner should work now, once it says enough to work from. One nobody has, as an
 * imported issue is, becomes the starter's. A failed one starts again with Retry in the inbox.
 * `machine` pins it to one machine, null to none; left out, it keeps the one it has, unless that is
 * neither the starter's nor the assignee's: an assignee doesn't start work on the assigner's machine.
 */
export async function startTask(deps: TaskDeps, id: string, machine?: unknown): Promise<TaskOutcome> {
  const me = await worker(deps);
  if (!me) return refuse(REFUSED.work);
  const chosen = pickSchema.safeParse(machine);
  if (!chosen.success) return refuse("The machine is not valid.");
  const picked = chosen.data;
  const registry = await deps.newJob.registry(me.user);
  return deps.db.transaction(async (tx) => {
    const asked = await lockTask(tx, id, me.scope);
    if (!asked) return refuse(STALE);
    if (asked.status !== "backlog") return refuse(STALE);
    const starter = me.user.email.trim().toLowerCase();
    const assignee = asked.assignee ?? starter;
    const problems = [...missingToStart(asked), ...[repoProblem(asked, registry) ?? []].flat()];
    if (problems.length > 0) return refuse(`${taskKey(asked.number)} can't start yet. ${problems.join(" ")}`);
    const pin = await pinOf(picked === undefined ? checkMachine(tx, asked.machine_id, [starter, assignee]) : checkPick(tx, picked, starter));
    if (!pin.ok) return pin;
    const { machine_id } = pin;
    const moved = await move(tx, id, ["backlog"], "ready");
    if (!moved) return refuse(STALE);
    if (moved.assignee !== assignee || moved.machine_id !== machine_id) await tx.update(tasks).set({ assignee, machine_id }).where(eq(tasks.id, id));
    await tx.insert(intents).values(await claimIntent(tx, { ...moved, assignee, machine_id }));
    const waits = `${taskKey(moved.number)} is waiting for a runner.${picked === undefined && machine_id !== moved.machine_id ? DROPPED : ""}`;
    return { ok: true, message: !machine_id && (await lacksMachine(tx, assignee)) ? `${waits} No machine can take it yet: ${assignee} has none and none is shared.` : waits };
  });
}

const pickSchema = z.string().trim().min(1).nullable().optional();

const DROPPED = " The machine it named is someone else's, so it no longer waits for that one.";

/** The machine a check settled on, or the refusal it threw. */
const pinOf = (check: Promise<string | null>) =>
  check.then(
    (machine_id) => ({ ok: true, machine_id }) as const,
    (error: unknown) => refuse(error instanceof Error ? error.message : String(error)),
  );

/** Takes back a task no runner started, or one that failed or was canceled, so Start can run it again. One claimed at the same moment is stopped by the runner's next look at the Board. */
export async function backlogTask(deps: TaskDeps, id: string): Promise<TaskOutcome> {
  const me = await worker(deps);
  if (!me) return refuse(REFUSED.work);
  return deps.db.transaction(async (tx) => {
    const task = (await lockTask(tx, id, me.scope)) && (await move(tx, id, ["ready", "failed", "canceled"], "backlog"));
    if (!task) return refuse(STALE);
    await closeClaims(tx, id);
    return { ok: true, message: `${taskKey(task.number)} is back in the backlog.` };
  });
}

/** Cancels the task; a job that is still going is stopped, and its pull request stays open. */
export async function cancelTask(deps: TaskDeps, id: string): Promise<TaskOutcome> {
  const me = await worker(deps);
  if (!me) return refuse(REFUSED.work);
  return deps.db.transaction(async (tx) => {
    const task = (await lockTask(tx, id, me.scope)) && (await move(tx, id, ["backlog", "ready", "in_progress", "in_review", "failed"], "canceled"));
    if (!task) return refuse(STALE);
    await closeClaims(tx, id);
    const [job] = await tx.select({ id: jobs.id, stage: jobs.stage }).from(jobs).where(eq(jobs.id, jobId("board", id)));
    const key = taskKey(task.number);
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
  const [kept] = await deps.db.select({ assignee: tasks.assignee, created_by: tasks.created_by, machine_id: tasks.machine_id }).from(tasks).where(and(eq(tasks.id, id), scoped(me.scope, TASK_WHOSE)));
  if (!kept) return refuse(STALE);
  const labels = await jobLabels(deps.newJob, me.user, parsed.data);
  if (!labels.ok) return refuse(labels.message);
  const owns = me.scope === "all" || ownsTask(me.scope.person, kept.created_by);
  const asked = parsed.data.assignee?.trim().toLowerCase() ?? null;
  if (!owns && asked && asked !== kept.assignee) return refuse("Only whoever filed the task can change who has it.");
  const assignee = owns ? asked : kept.assignee;
  // Someone who left the team keeps their tasks, so saving one with its assignee unchanged is fine.
  const people = assignee === kept.assignee ? ({ ok: true } as const) : await jobPeople(deps.newJob, me.user, parsed.data);
  if (!people.ok) return refuse(people.message);
  // A machine it already names may be one the viewer doesn't see, so only another choice is held to
  // theirs. It doesn't go along to a new assignee unless it is one of the two's.
  const picked = parsed.data.machineId ?? null;
  const editor = me.user.email.trim().toLowerCase();
  const pin = await pinOf(picked === kept.machine_id ? checkMachine(deps.db, picked, assignee === kept.assignee ? undefined : [assignee, editor]) : checkPick(deps.db, picked, editor));
  if (!pin.ok) return pin;
  const target = pin.machine_id;
  return deps.db.transaction(async (tx) => {
    // The claim's lock, so a runner either claims the task as it was or as it is now.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('projecthub-factory linear-poll'))`);
    const [running] = await tx.select({ id: jobs.id }).from(jobs).where(and(eq(jobs.id, jobId("board", id)), ne(jobs.stage, "failed")));
    if (running) return refuse("A runner is working on this task. Stop it first.");
    const before = await lockTask(tx, id, me.scope);
    // Someone else assigned or pinned it since `kept` was read, which the checks above went by.
    if (!before || before.assignee !== kept.assignee || before.machine_id !== kept.machine_id) return refuse(STALE);
    const missing = before.status === "ready" ? missingToStart({ ...parsed.data, done_when: parsed.data.doneWhen }) : [];
    if (missing.length > 0) return refuse(`It is waiting for a runner, so it has to say enough to start. ${missing.join(" ")}`);
    const [task] = await tx
      .update(tasks)
      .set({ title: parsed.data.title, description: parsed.data.description, kind: parsed.data.kind ?? null, done_when: parsed.data.doneWhen || null, overrides: overridesOf(labels.labels), assignee, machine_id: target, updated_at: sql`now()` })
      .where(and(eq(tasks.id, id), inArray(tasks.status, [...EDITABLE])))
      .returning();
    if (!task) return refuse(STALE);
    // A retry goes to the machine the job names.
    await tx.update(jobs).set({ target_machine_id: target }).where(and(eq(jobs.id, jobId("board", id)), or(isNull(jobs.machine_id), eq(jobs.stage, "failed"))));
    if (task.status === "ready") {
      await closeClaims(tx, id);
      await tx.insert(intents).values(await claimIntent(tx, task));
    }
    return { ok: true, message: `Saved ${taskKey(task.number)}.${target === picked ? "" : DROPPED}` };
  });
}
