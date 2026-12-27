import type { Summary } from "./outcomes";

// Whether jobs under one playbook version ended worse than jobs under the one before it. A rule of
// thumb for a person to read, not a test of significance: with the few jobs a factory runs it only
// speaks when each side has enough finished jobs, and it only calls a difference that is large.
// Pure, so the watch script and the regressions share it.

/** Finished jobs each side needs before the comparison says anything. */
export const MIN_FINISHED = 10;
/** The rise in the share of jobs that failed or were reverted that counts as worse (and the fall that counts as better). */
export const MOVE_BY = 0.2;
/** The bad jobs the worse side needs, so a rate over a handful is not taken for a trend. */
export const MIN_BAD = 3;

export const VERDICTS = ["not_enough_data", "worse", "better", "same"] as const;
export type Verdict = (typeof VERDICTS)[number];

export type Standing = { finished: number; bad: number; badRate: number | null };

export function standing(s: Summary): Standing {
  const merged = s.counts.merged_auto + s.counts.merged_owner;
  const bad = s.counts.failed + s.counts.reverted;
  const finished = merged + bad;
  return { finished, bad, badRate: finished === 0 ? null : bad / finished };
}

export type Comparison = { verdict: Verdict; reason: string; before: Standing; after: Standing };

const percent = (value: number) => `${Math.round(value * 100)}%`;

/** `before` is the version that came first. */
export function compare(beforeSummary: Summary, afterSummary: Summary): Comparison {
  const before = standing(beforeSummary);
  const after = standing(afterSummary);
  const result = (verdict: Verdict, reason: string): Comparison => ({ verdict, reason, before, after });
  if (before.finished < MIN_FINISHED || after.finished < MIN_FINISHED) {
    return result("not_enough_data", `Each side needs ${MIN_FINISHED} finished jobs; there are ${before.finished} before and ${after.finished} after.`);
  }
  const was = before.badRate!;
  const is = after.badRate!;
  const summary = `${percent(was)} failed or reverted before (${before.bad} of ${before.finished}), ${percent(is)} after (${after.bad} of ${after.finished}).`;
  if (is - was >= MOVE_BY && after.bad >= MIN_BAD) return result("worse", summary);
  if (was - is >= MOVE_BY && before.bad >= MIN_BAD) return result("better", summary);
  return result("same", summary);
}
