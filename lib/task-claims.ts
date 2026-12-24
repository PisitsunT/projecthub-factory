import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type * as schema from "../db/schema";
import { machines, type TaskRow } from "../db/schema";
import { jobId } from "./sources/shapes";

// Shared by the Board's adapter, which files a task, and lib/task-actions.ts, which starts one.

/** Asks a runner to claim ready tasks now. One pinned to a machine names it in detail, so that machine's runner takes the intent. */
export const claimIntent = (task: Pick<TaskRow, "id" | "machine_id">) => ({
  id: `panel:claim:${task.id}:${randomUUID()}`,
  kind: "claim" as const,
  job_id: jobId("board", task.id),
  detail: task.machine_id,
  created_at: new Date(),
});

export async function checkMachine(db: Pick<NodePgDatabase<typeof schema>, "select">, machineId: string | null | undefined) {
  if (!machineId) return;
  const [known] = await db.select({ id: machines.id }).from(machines).where(eq(machines.id, machineId));
  if (!known) throw new Error(`no machine ${machineId} has reported in`);
}
