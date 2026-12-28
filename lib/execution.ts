import { z } from "zod";

/**
 * Where a runner starts new factory work: in its own T3, in a Modal sandbox per job with a T3 inside,
 * or in an Upstash Box per job where Claude Code runs on its own (lib/box-agent.ts) and there is no T3.
 */
export const EXECUTIONS = ["local", "modal", "box"] as const;
export const executionSchema = z.enum(EXECUTIONS);
export type Execution = z.infer<typeof executionSchema>;

export const DEFAULT_EXECUTION: Execution = "local";

/** Whether the work runs in a machine of its own that ending the job ends: a Modal sandbox or a Box. */
export const isCloud = (execution: Execution | null | undefined) => execution === "modal" || execution === "box";

/**
 * Where a claimed job's sandbox is: running while sandbox_id is set, hibernated while only its
 * snapshot is left, null for a job that never ran in one or gave it back.
 */
export type SandboxState = "running" | "hibernated";

export function sandboxState(job: { sandbox_id: string | null; sandbox_snapshot: string | null }): SandboxState | null {
  if (job.sandbox_id) return "running";
  return job.sandbox_snapshot ? "hibernated" : null;
}
