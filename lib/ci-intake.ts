import { z } from "zod";

// A failing check on a repo's base branch becomes a Board task, so a red main is picked up without
// someone noticing it first. GitHub's check_suite delivery records a main_ci_failed intent
// (lib/webhooks.ts); a runner reads the commit's checks and asks the panel to file the task
// (runner/main-ci.ts, lib/runner-api/ci.ts). What the task says is in lib/ci-task.ts, apart from
// this because the repository form bundles this file for the browser.
//
// Off by default, per repo. `backlog` files the task for a person to start; `ready` files one the
// factory starts at once.

export const CI_INTAKE_MODES = ["off", "backlog", "ready"] as const;
export const ciIntakeSchema = z.enum(CI_INTAKE_MODES);
export type CiIntake = z.infer<typeof ciIntakeSchema>;

export const CI_INTAKE_LABELS: Record<CiIntake, string> = { off: "Off", backlog: "File to the backlog", ready: "File and start" };

/** The tag every task made here carries, which also tells an open one from a person's task. */
export const CI_TAG = "ci-failure";

/** How many tasks per repo a day; a runner's config may change it. */
export const CI_MAX_PER_DAY = 3;

/** Two failed repair tasks for one check inside this window stop more being filed for it. */
export const CI_LOOP_WINDOW_MS = 24 * 3_600_000;
export const CI_LOOP_LIMIT = 2;

/** What the webhook records: the commit the base branch's checks failed on. */
export const mainCiDetailSchema = z.object({
  repo: z.string(),
  sha: z.string(),
  branch: z.string(),
  suiteId: z.number().int().optional(),
});
export type MainCiDetail = z.infer<typeof mainCiDetailSchema>;

/** The longest log excerpt a check carries. */
export const CI_LOG_CHARS = 2500;

/** One failed check as GitHub reports it; the text is CI's own and may be long. */
export const failedCheckSchema = z.object({
  name: z.string(),
  url: z.string().nullable().optional(),
  title: z.string().nullable().optional(),
  summary: z.string().nullable().optional(),
  conclusion: z.string().nullable().optional(),
  /** The check suite it ran in, which a workflow run names too; a commit status has none. */
  suite: z.number().int().nullable().optional(),
  /** Where its job's log stops, already cleaned of secrets (`logExcerpt` in lib/ci-task.ts). */
  log: z.string().max(CI_LOG_CHARS).nullable().optional(),
});
export type FailedCheck = z.infer<typeof failedCheckSchema>;

export const ciFileInput = z.strictObject({
  repo: z.string(),
  sha: z.string(),
  branch: z.string(),
  failed: z.array(failedCheckSchema).min(1),
  author: z.string().nullable().optional(),
  message: z.string().nullable().optional(),
  /** The failed jobs were run a second time and failed again. */
  reran: z.boolean().default(false),
  maxPerDay: z.number().int().positive().default(CI_MAX_PER_DAY),
  /** Only says whether a task would be filed; the runner asks before it spends CI minutes on a rerun. */
  dry: z.boolean().default(false),
  at: z.date(),
});
export type CiFileInput = z.input<typeof ciFileInput>;

export const CI_SKIPS = [
  "intake is off for this repo",
  "the repo is not registered or is disabled",
  "an open CI-failure task covers this repo",
  "this commit already has a task",
  "the factory's own merge is being watched or was reverted",
  "the daily limit is reached",
  "two repairs of this check failed in the last day",
] as const;
export type CiSkip = (typeof CI_SKIPS)[number];
