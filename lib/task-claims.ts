import { randomUUID } from "node:crypto";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type * as schema from "../db/schema";
import { tasks, type TaskRow } from "../db/schema";
import { machineFor } from "./machine-owner";
import { jobId } from "./sources/shapes";

// Shared by the Board's adapter, which files a task, and lib/task-actions.ts, which starts one.

/** Whose a task is, as lib/scope.ts asks it of a table. */
export const TASK_WHOSE = { person: tasks.assignee, created_by: tasks.created_by, project: tasks.project };

/**
 * Asks a runner to claim ready tasks now. It names the machine the task is pinned to, or its
 * person's own, in detail, so that machine's runner takes the intent.
 */
export const claimIntent = async (db: Pick<NodePgDatabase<typeof schema>, "select">, task: Pick<TaskRow, "id" | "machine_id" | "assignee" | "project">) => ({
  id: `panel:claim:${task.id}:${randomUUID()}`,
  kind: "claim" as const,
  job_id: jobId("board", task.id),
  detail: task.machine_id ?? (await machineFor(db, task.assignee, task.project)),
  created_at: new Date(),
});
