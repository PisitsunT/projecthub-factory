import { z } from "zod";
import type { RepoSettingsRow } from "../db/schema";

// The branch a repo's jobs start from and their pull requests target. Kept free of the database so
// client components can use it.

/** What a repo that names no base branch works on. */
export const DEFAULT_BASE = "main";

export const baseBranch = (row: Pick<RepoSettingsRow, "base_branch"> | undefined) => row?.base_branch ?? DEFAULT_BASE;

/** What git allows in a branch name, less the characters a shell or a refspec reads. */
const BRANCH = /^[A-Za-z0-9_][A-Za-z0-9_./-]*$/;

/** A repo's base branch as the panel takes it; empty means none is named. */
export const baseBranchSchema = z
  .string()
  .trim()
  .max(200, "The branch name is too long.")
  .refine(
    (name) => name === "" || (BRANCH.test(name) && !/\.\.|\/\/|\/\.|[./]$|\.lock(\/|$)/.test(name)),
    "Write the base branch as Git names it, such as develop, without origin/.",
  )
  .refine((name) => !name.startsWith("origin/") && !name.startsWith("refs/"), "Write the base branch as Git names it, such as develop, without origin/.")
  .refine((name) => !name.startsWith("factory/"), "Branches under factory/ are the factory's own work, so one can't be the base.")
  .transform((name) => name || null);

/** The branch at the start of a sentence. */
export const branchTitle = (base: string) => (base === DEFAULT_BASE ? "Main" : base);

/**
 * What a thread is told when its repo names a base branch: GitHub's own default for a new pull
 * request is the repo's default branch, which may be another one.
 */
export function withBaseBranch(message: string, base: string | null | undefined) {
  if (!base) return message;
  return [
    message,
    "",
    "## Base branch",
    "",
    `This repository's base branch is ${base}. Your worktree was cut from origin/${base}. Open the pull request against it (\`gh pr create --base ${base}\`), compare and merge with origin/${base}, and never push to ${base} itself. Where a playbook says main or the default branch, read ${base}. The factory does not merge a pull request that targets another branch.`,
  ].join("\n");
}

/** Why a pull request may not merge: it targets another branch than the one its job was told. Jobs from before that was recorded have none to compare. */
export const wrongBase = (told: string | null, target: string) =>
  told && told !== target ? `The pull request targets ${target}, but this job's base branch is ${told}. Change the base on GitHub, then merge.` : null;
