import { z } from "zod";
import { REVIEW_LABEL } from "./merge-decision";
import type { FileDraft } from "./sources/types";
import { OVERRIDE_GROUPS } from "./ticket-overrides";

// Now and then a repo gets a Board task to delete tests that no longer test anything
// (lib/runner-api/prune.ts files it, from the runner's timer). Off by default, per repo. One task is
// open at a time and each removes a few tests, so its pull request stays small enough to read.
//
// Deleting a test hides whatever it would have caught, and green checks can't show that. So the
// task carries the review label, and its pull request always waits for a person.

export const TEST_PRUNE_MODES = ["off", "backlog", "ready"] as const;
export const testPruneSchema = z.enum(TEST_PRUNE_MODES);
export type TestPrune = z.infer<typeof testPruneSchema>;

export const TEST_PRUNE_LABELS: Record<TestPrune, string> = { off: "Off", backlog: "File to the backlog", ready: "File and start" };

/** The tag every task made here carries, which also tells an earlier one from a person's task. */
export const PRUNE_TAG = "test-prune";

/** Days between two tasks for a repo; a runner's config may change it. */
export const PRUNE_EVERY_DAYS = 7;

const DESCRIPTION = [
  "Find tests in this repository that no longer test anything, and delete at most three of them, or one file's worth when they belong together. This task is filed on a schedule; nobody saw a particular test go stale.",
  [
    "## What may go",
    "",
    "- A test of code, a page, a route or a flag that is gone or that nothing can reach any more.",
    "- A test that is always skipped, where the reason it was skipped no longer exists or the code it covered is gone.",
    "- A test that repeats another one: the same setup and the same expectations.",
    "- Helpers, fixtures and snapshots that only a deleted test used.",
  ].join("\n"),
  [
    "## What must stay",
    "",
    "- A test that fails, is flaky or is slow. That is a problem to report in the assessment's `notes`, not a reason to delete it.",
    "- A test of behavior that still exists, however old or ugly it is, unless another test expects the same.",
    "- Anything you are not sure about. Leave it and name it in `notes`.",
  ].join("\n"),
  [
    "## How to do it",
    "",
    "- For each test, show that what it covers is gone: search for uses, dynamic ones too, and find the commit that removed it.",
    "- Change nothing but tests and what only they used. Product code, CI and coverage limits stay as they are.",
    "- In the pull request, list each deleted test with that evidence, or with the test that still covers the same.",
    "- When you find nothing to delete, open no pull request: report `failed` with the summary \"Nothing to prune\" and what you looked at.",
  ].join("\n"),
].join("\n\n");

export function pruneDraft(requestId: string, repo: string, mode: Exclude<TestPrune, "off">): FileDraft {
  return {
    requestId,
    title: `[Test pruner] ${repo}: delete tests that no longer test anything`.slice(0, 200),
    description: DESCRIPTION,
    kind: "chore",
    doneWhen: "At most three stale tests are deleted, each with evidence that what it covered is gone or covered elsewhere, and every check passes.",
    // The full name, since a display name can change before the task is started.
    labels: [{ group: OVERRIDE_GROUPS.repository, name: repo }],
    tags: [PRUNE_TAG, REVIEW_LABEL],
    backlog: mode === "backlog",
  };
}
