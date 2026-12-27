import { z } from "zod";
import { agentTeamSchema } from "./agent-team";
import { executionSchema } from "./execution";
import { TASK_KINDS } from "./task-kinds";

// Shared by the new-job form and the server action; kept apart from lib/new-job.ts so the form
// does not bundle the Linear client.

export const newJobSchema = z.object({
  title: z.string().trim().min(3, "Give the job a title of at least 3 characters.").max(200, "Keep the title under 200 characters."),
  description: z.string().trim().max(10_000, "Keep the description under 10,000 characters."),
  /** What the work is and how to tell it is done; Start needs them (lib/task-kinds.ts), the backlog doesn't. */
  kind: z.enum(TASK_KINDS).optional(),
  doneWhen: z.string().trim().max(5_000, "Keep Done when under 5,000 characters.").optional(),
  /** A writer, reviewer and tester instead of one agent. */
  agentTeam: agentTeamSchema.optional(),
  /** Chosen when the form opens, so a double submit or a retried request creates one issue. */
  requestId: z.uuid(),
  /** A harness's provider instance id; unset files the issue without a Harness label, so Settings decide. */
  provider: z.string().trim().min(1).optional(),
  /** Unset files the issue without a Runs on label. */
  execution: executionSchema.optional(),
  /** The repo's full name; unset means the default repo. Either way the issue gets its Repository label. */
  repo: z.string().trim().min(1).optional(),
  /** The owner responsible, by email. */
  assignee: z.string().trim().min(1).optional(),
  /** The one machine that may run it; unset lets any runner take it. */
  machineId: z.string().trim().min(1).optional(),
  /** Written down only; Start on the Board hands it to the runners. */
  backlog: z.boolean().optional(),
});
export type NewJob = z.infer<typeof newJobSchema>;

export const taskEditSchema = newJobSchema.omit({ requestId: true, backlog: true });
export type TaskEdit = z.infer<typeof taskEditSchema>;

export type NewJobOutcome =
  /** `missing`: it was to start at once but doesn't say enough yet, so it waits in the backlog. */
  | { ok: true; identifier: string; url: string; missing?: string[] }
  | { ok: false; status: 400 | 403 | 502; message: string };

/** Images a job can carry. Vercel takes at most 4.5 MB per request, so one upload stays under it. */
export const JOB_IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif"] as const;
export const MAX_JOB_IMAGE_BYTES = 4 * 1024 * 1024;

export type ImageUploadOutcome = { ok: true; markdown: string } | { ok: false; status: 400 | 403 | 413 | 502; message: string };
