import type { JobRow } from "../db/schema";
import { mergeDecisionSchema } from "./merge-decision";
import { parseAssessment } from "./assessment";

// How each job ended and what it cost, for judging whether a change to the playbooks helped. Read
// only: nothing here writes to a job or reaches the runner. Pure, so the report script and the
// regressions share the rules.

export const OUTCOMES = ["merged_auto", "merged_owner", "reverted", "failed", "waiting", "awaiting_owner", "in_review", "in_progress"] as const;
export type Outcome = (typeof OUTCOMES)[number];

export const OUTCOME_LABELS: Record<Outcome, string> = {
  merged_auto: "Merged by the factory",
  merged_owner: "Merged by the owner",
  reverted: "Merged, then reverted",
  failed: "Failed",
  waiting: "Waiting for an answer",
  awaiting_owner: "Waiting for the owner's review",
  in_review: "PR open, factory deciding",
  in_progress: "Still working",
};

/** Outcomes a job does not leave on its own. */
export const FINISHED_OUTCOMES = ["merged_auto", "merged_owner", "reverted", "failed"] as const satisfies readonly Outcome[];

export type OutcomeJob = Pick<JobRow, "stage" | "attempt" | "kind" | "model" | "claimed_at" | "merge_decision" | "merge_assessment" | "playbook_version">;

/** A job and what its runs spent, in USD; null when some run's model has no known price. */
export type OutcomeRow = OutcomeJob & { cost: number | null };

export function outcomeOf(job: Pick<OutcomeJob, "stage" | "merge_decision">): Outcome {
  const decision = mergeDecisionSchema.safeParse(job.merge_decision).data;
  const watch = decision?.watch?.state;
  if (watch === "reverted" || watch === "revert_failed") return "reverted";
  switch (job.stage) {
    case "merged":
      return decision?.merged?.via === "auto" ? "merged_auto" : "merged_owner";
    case "failed":
      return "failed";
    case "waiting":
      return "waiting";
    case "pr":
      return decision?.outcome === "handover" ? "awaiting_owner" : "in_review";
    default:
      return "in_progress";
  }
}

const isMerged = (o: Outcome) => o === "merged_auto" || o === "merged_owner";
const isFinished = (o: Outcome) => (FINISHED_OUTCOMES as readonly Outcome[]).includes(o);

const share = (part: number, whole: number) => (whole === 0 ? null : part / whole);

export type Summary = {
  jobs: number;
  counts: Record<Outcome, number>;
  /** Of the finished jobs, the share that merged and stayed merged. */
  mergeRate: number | null;
  /** Of the merges that stayed, the share the factory made itself. */
  autoShare: number | null;
  /** Of the jobs that merged, the share that was reverted. */
  revertRate: number | null;
  failRate: number | null;
  /** Of all jobs, the share that needed a second attempt. */
  retryRate: number | null;
  /** Of the jobs that recommended merge and finished, how many ended reverted or failed. */
  recommendedMergeBad: { of: number; bad: number };
  /** Of the jobs that recommended handover and finished, how many ended merged anyway. */
  recommendedHandoverMerged: { of: number; merged: number };
  /** Spend over every job counted, divided by merged jobs; null when nothing merged or a price is unknown. */
  costPerMerged: number | null;
  /** Rows whose cost could not be priced. */
  unpriced: number;
};

export function summarize(rows: readonly OutcomeRow[]): Summary {
  const counts = Object.fromEntries(OUTCOMES.map((o) => [o, 0])) as Record<Outcome, number>;
  const recommendedMerge = { of: 0, bad: 0 };
  const recommendedHandover = { of: 0, merged: 0 };
  let retried = 0;
  let spend = 0;
  let unpriced = 0;
  for (const row of rows) {
    const outcome = outcomeOf(row);
    counts[outcome]++;
    if (row.attempt > 1) retried++;
    if (row.cost === null) unpriced++;
    else spend += row.cost;
    if (!isFinished(outcome)) continue;
    const recommendation = parseAssessment(row.merge_assessment)?.recommendation;
    if (recommendation === "merge") {
      recommendedMerge.of++;
      if (outcome === "reverted" || outcome === "failed") recommendedMerge.bad++;
    } else if (recommendation === "handover") {
      recommendedHandover.of++;
      if (isMerged(outcome)) recommendedHandover.merged++;
    }
  }
  const merged = counts.merged_auto + counts.merged_owner;
  const finished = merged + counts.reverted + counts.failed;
  return {
    jobs: rows.length,
    counts,
    mergeRate: share(merged, finished),
    autoShare: share(counts.merged_auto, merged),
    revertRate: share(counts.reverted, merged + counts.reverted),
    failRate: share(counts.failed, finished),
    retryRate: share(retried, rows.length),
    recommendedMergeBad: recommendedMerge,
    recommendedHandoverMerged: recommendedHandover,
    costPerMerged: unpriced === 0 && merged > 0 ? spend / merged : null,
    unpriced,
  };
}

/** The Monday, in UTC, of the week the job was claimed in, as YYYY-MM-DD. */
export function weekOf(at: Date): string {
  const day = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate()));
  day.setUTCDate(day.getUTCDate() - ((day.getUTCDay() + 6) % 7));
  return day.toISOString().slice(0, 10);
}

/** Summaries by a job's group, sorted by the group's name. */
export function groupSummaries(rows: readonly OutcomeRow[], key: (row: OutcomeRow) => string): [string, Summary][] {
  const groups = new Map<string, OutcomeRow[]>();
  for (const row of rows) groups.set(key(row), [...(groups.get(key(row)) ?? []), row]);
  return [...groups.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([name, group]) => [name, summarize(group)]);
}
