import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { MainCiDetail } from "./ci-intake";
import type { FeedbackDetail } from "./inbox";
import type { JobId } from "./sources/shapes";

export const hmacHex = (secret: string, body: string) => createHmac("sha256", secret).update(body).digest("hex");

export function sameHex(given: string, expected: string) {
  const a = Buffer.from(given, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

export type Verdict = { ok: true } | { ok: false; reason: string };

/** `X-Hub-Signature-256` is `sha256=` plus the hex HMAC-SHA256 of the raw body. */
export function verifyGithub(rawBody: string, signature: string | null, secret: string | undefined): Verdict {
  if (!secret) return { ok: false, reason: "no webhook secret configured" };
  if (!signature || !sameHex(signature, `sha256=${hmacHex(secret, rawBody)}`)) {
    return { ok: false, reason: "bad signature" };
  }
  return { ok: true };
}

export type IntentDraft = {
  kind: "claim" | "stop" | "answer" | "merged" | "recheck_conflicts" | "request_changes" | "repo_push" | "main_ci_failed";
  /** Keys the intent instead of the delivery, so two deliveries about the same thing record it once. */
  key?: string;
  jobId?: JobId;
  prUrl?: string;
  detail?: string;
};

const githubPrSchema = z.object({
  action: z.string(),
  pull_request: z.object({ html_url: z.string(), merged: z.boolean().nullable().optional() }),
});
const githubPushSchema = z.object({
  ref: z.string(),
  after: z.string().optional(),
  repository: z.object({ default_branch: z.string(), full_name: z.string().optional() }),
  commits: z.array(z.object({ added: z.array(z.string()).optional(), removed: z.array(z.string()).optional(), modified: z.array(z.string()).optional() })).optional(),
  size: z.number().int().optional(),
  distinct_size: z.number().int().optional(),
  forced: z.boolean().optional(),
});

/** GitHub may list only this many of a push's commits, so a push with that many may have changed paths it does not name. */
export const PUSH_COMMITS_LISTED = 20;

/** At most this many changed paths go in a push's intent; a push with more counts as touching everything. */
export const PUSH_FILES_MAX = 2000;

export const repoPushDetailSchema = z.object({
  repo: z.string(),
  after: z.string().optional(),
  files: z.array(z.string()),
  /** The file list may miss paths: more than the intent keeps, commits GitHub left out, or a forced push. */
  truncated: z.boolean().optional(),
});
export type RepoPushDetail = z.infer<typeof repoPushDetailSchema>;

const githubReviewSchema = z.object({
  action: z.string(),
  review: z.object({
    id: z.number().int(),
    state: z.string(),
    body: z.string().nullable().optional(),
    user: z.object({ login: z.string(), type: z.string() }).nullable(),
  }),
  pull_request: z.object({ html_url: z.string(), head: z.object({ ref: z.string() }).optional() }),
});

/** Reviews the factory forwards to the thread; an approval or a dismissal asks for nothing. */
const FORWARDED_REVIEWS = new Set(["changes_requested", "commented"]);

/**
 * A person's review asking for changes, or commenting on the code. Bots, the factory's own App
 * among them, are not reviewers here; Bugbot's findings reach the agent through its own playbook.
 */
function reviewIntent(body: unknown): IntentDraft | null {
  const { action, review, pull_request } = githubReviewSchema.parse(body);
  if (action !== "submitted" || !FORWARDED_REVIEWS.has(review.state.toLowerCase())) return null;
  if (!review.user || review.user.type === "Bot" || review.user.login.endsWith("[bot]")) return null;
  const detail: FeedbackDetail = {
    from: "github",
    id: `review:${review.id}`,
    reviewId: review.id,
    reviewer: review.user.login,
    state: review.state.toLowerCase(),
    body: review.body ?? "",
    ...(pull_request.head && { branch: pull_request.head.ref }),
  };
  return { kind: "request_changes", key: detail.id, prUrl: pull_request.html_url, detail: JSON.stringify(detail) };
}

const githubCheckSuiteSchema = z.object({
  action: z.string(),
  check_suite: z.object({ id: z.number().int(), head_sha: z.string(), head_branch: z.string().nullable(), conclusion: z.string().nullable() }),
  repository: z.object({ default_branch: z.string(), full_name: z.string() }),
});

/** The repo a push or a finished check suite belongs to, whose base branch decides what it means; null for any other delivery. */
export function eventRepo(event: string, body: unknown) {
  if (event === "push") return githubPushSchema.parse(body).repository.full_name ?? null;
  if (event === "check_suite") return githubCheckSuiteSchema.safeParse(body).data?.repository.full_name ?? null;
  return null;
}

/** Conclusions that make a suite a failure worth a task; a cancelled or skipped suite is not one. */
const CI_FAILED = new Set(["failure", "timed_out"]);

/**
 * A check suite that finished red on the repo's base branch. A pull request's branch, and any other
 * branch, never counts; the runner decides whether the commit is still the tip and whether the
 * repo wants a task (lib/ci-intake.ts).
 */
export function checkSuiteIntent(event: string, body: unknown, base: string | null = null): IntentDraft | null {
  if (event !== "check_suite") return null;
  const parsed = githubCheckSuiteSchema.safeParse(body);
  if (!parsed.success) return null;
  const { action, check_suite: suite, repository } = parsed.data;
  if (action !== "completed" || !suite.conclusion || !CI_FAILED.has(suite.conclusion)) return null;
  if (suite.head_branch !== (base ?? repository.default_branch)) return null;
  const detail: MainCiDetail = { repo: repository.full_name, sha: suite.head_sha, branch: suite.head_branch, suiteId: suite.id };
  // By suite, since the first of a commit to fail may hold only checks the branch doesn't require; the task's id keeps it to one per commit.
  return { kind: "main_ci_failed", key: `main-ci:${repository.full_name.toLowerCase()}:${suite.head_sha}:${suite.id}`, detail: JSON.stringify(detail) };
}

/** Whether the push went to the branch the factory follows: the base branch the repo names, else GitHub's default branch. */
const toBase = (push: z.infer<typeof githubPushSchema>, base: string | null) => push.ref === `refs/heads/${base ?? push.repository.default_branch}`;

/** A push to a repo's base branch, with the paths it changed, so a runner can tell whether a warm image went stale. */
export function githubPushIntent(event: string, body: unknown, base: string | null = null): IntentDraft | null {
  if (event !== "push") return null;
  const push = githubPushSchema.parse(body);
  if (!toBase(push, base) || !push.repository.full_name) return null;
  const commits = push.commits ?? [];
  const files = [...new Set(commits.flatMap((c) => [...(c.added ?? []), ...(c.removed ?? []), ...(c.modified ?? [])]))];
  const partial = commits.length >= PUSH_COMMITS_LISTED || Math.max(push.size ?? 0, push.distinct_size ?? 0) > commits.length || push.forced === true;
  const detail: RepoPushDetail = {
    repo: push.repository.full_name,
    ...(push.after && { after: push.after }),
    files: files.slice(0, PUSH_FILES_MAX),
    ...((partial || files.length > PUSH_FILES_MAX) && { truncated: true }),
  };
  return { kind: "repo_push", key: `repo-push:${push.repository.full_name}:${push.after ?? push.ref}`, detail: JSON.stringify(detail) };
}

/** What a GitHub delivery means: a merged PR, a person's review to forward, or a push to the base branch that may cause conflicts. */
export function githubIntent(event: string, body: unknown, base: string | null = null): IntentDraft | null {
  if (event === "pull_request") {
    const pr = githubPrSchema.parse(body);
    return pr.action === "closed" && pr.pull_request.merged
      ? { kind: "merged", prUrl: pr.pull_request.html_url }
      : null;
  }
  if (event === "pull_request_review") return reviewIntent(body);
  if (event === "push") {
    const push = githubPushSchema.parse(body);
    return toBase(push, base) ? { kind: "recheck_conflicts", detail: push.ref } : null;
  }
  return null;
}
