import { z } from "zod";

// A factory pull request whose checks fail, or that Bugbot has open findings on, after its run ended
// goes back to the same thread to be fixed, once per head and at most so many times per attempt
// (runner/pr-fixes.ts). Each round is recorded on the job, so the count holds across restarts. Off
// until a repo sets how many rounds it allows; then, as before, the failure hands the PR over.

export const FIX_ROUNDS_MAX = 5;
export const fixRoundsSchema = z.number().int().min(0).max(FIX_ROUNDS_MAX);

/** One send-back: the head that failed and what was wrong with it. */
export type FixRound = { head: string; at: string; why: string[] };
