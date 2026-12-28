import { z } from "zod";
import type { FailedCheck } from "../ci-intake";
import { CONFIDENCE_CHECK } from "../confidence";
import type { ReviewComment } from "../inbox";
import { DEFAULT_NO_CI_GRACE_MS, type BugbotFinding, type BugbotReview, type ChangedFile, type CheckState, type MergeMethod } from "../merge-decision";
import { addedInPatch, findSecrets, pullSecrets, wholeFile, type AddedFile, type PullSecrets } from "../secret-scan";
import { GITHUB_API, GITHUB_API_VERSION, GitHubError, githubRequest, installationTokens, type RepoName, type TokenSource } from "./app";

export type PullState = "open" | "closed" | "merged";
export type Mergeable = "mergeable" | "conflicting" | "unknown";
export type PullRequest = { state: PullState; mergeable: Mergeable; headSha: string; baseRef: string; title: string };
export type HeadPull = { state: PullState; headSha: string; mergedAt: Date | null; closedAt: Date | null };
export type BranchPull = { url: string; state: "open" | "merged" };
export type MergeResult =
  | { kind: "merged"; sha: string }
  | { kind: "not_mergeable"; message: string }
  | { kind: "head_moved"; message: string }
  | { kind: "forbidden"; message: string };
export type MergeOptions = { method?: MergeMethod; title?: string; message?: string };
/** What the factory's merge needs to know about the PR right before it merges. */
export type MergeCandidate = {
  state: PullState;
  headSha: string;
  baseRef: string;
  title: string;
  number: number;
  commits: number;
  mergeCommitSha: string | null;
  /** A GitHub App merged it; the factory's own merges are its App's. */
  mergedByBot: boolean;
};
export type RepoMerging = { method: MergeMethod; canPush: boolean };
export type CommentWrite = "created" | "updated" | "unchanged";

const PULL_URL = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)(?:[/?#].*)?$/;

export function parsePullUrl(url: string): { repo: RepoName; number: number } {
  const match = PULL_URL.exec(url);
  if (!match) throw new Error(`${url} is not a GitHub pull request URL`);
  return { repo: match[1] as RepoName, number: Number(match[2]) };
}

const pullSchema = z.object({
  state: z.enum(["open", "closed"]),
  merged_at: z.string().nullable(),
  closed_at: z.string().nullable(),
  head: z.object({ sha: z.string() }),
});

const stateOf = (pull: z.infer<typeof pullSchema>): PullState => (pull.merged_at ? "merged" : pull.state);

/** GitHub answers `mergeable: null` while it computes mergeability in the background. */
const mergeableOf = (mergeable: boolean | null): Mergeable =>
  mergeable === null ? "unknown" : mergeable ? "mergeable" : "conflicting";

const messageOf = (json: unknown) => z.object({ message: z.string() }).safeParse(json).data?.message ?? "";

export type PullDetail = { state: PullState; mergeable: Mergeable; headSha: string; baseRef: string };

const fileSchema = z.object({
  filename: z.string(),
  additions: z.number(),
  deletions: z.number(),
  status: z.string().optional(),
  /** The file's blob at the head. */
  sha: z.string().nullish(),
  /** Its hunks; GitHub leaves it out for a binary file and for a large diff. */
  patch: z.string().optional(),
});
type PullFile = z.infer<typeof fileSchema>;
const changedFile = ({ filename, additions, deletions }: PullFile): ChangedFile => ({ path: filename, additions, deletions });

const checkRunSchema = z.object({
  name: z.string(),
  status: z.string(),
  conclusion: z.string().nullable(),
  app: z.object({ slug: z.string() }).nullable().optional(),
  html_url: z.string().nullish(),
  external_id: z.string().nullish(),
  check_suite: z.object({ id: z.number().int() }).nullish(),
  output: z.object({ title: z.string().nullish(), summary: z.string().nullish() }).nullish(),
});
type CheckRun = z.infer<typeof checkRunSchema>;
const checkRunsSchema = z.object({ total_count: z.number(), check_runs: z.array(checkRunSchema) });
const combinedStatusSchema = z.object({ state: z.string(), total_count: z.number() });

const PASSING = new Set(["success", "neutral", "skipped"]);
/** The factory's own advice on the PR (lib/confidence.ts), which says nothing about whether the repo has CI or how it went. */
const isOurs = (run: CheckRun) => run.name === CONFIDENCE_CHECK.name && run.external_id === CONFIDENCE_CHECK.externalId;
/** Bugbot concludes neutral when it reviewed and posted findings, success when it found none. */
const BUGBOT_REVIEWED = new Set(["success", "neutral"]);
const isBugbot = (run: CheckRun) => /bugbot/i.test(run.name);

function bugbotReviewOf(runs: readonly CheckRun[]): BugbotReview {
  const bugbot = runs.filter(isBugbot);
  if (bugbot.length === 0 || bugbot.some((run) => run.status !== "completed")) return { state: "pending" };
  const failed = bugbot.find((run) => !BUGBOT_REVIEWED.has(run.conclusion ?? ""));
  return failed ? { state: "failed", conclusion: failed.conclusion ?? "no conclusion" } : { state: "reviewed" };
}

/**
 * What tells a commit nothing reported on from one whose CI has not started yet: when it was pushed,
 * the checks its base branch requires, and how long CI may take to show up.
 */
export type NoCiFacts = { pushedAt: number; now: number; graceMs: number; required: readonly string[] };

/**
 * Every check run and commit status on a commit, Bugbot's run aside. A commit nothing reported on
 * yet is pending: CI may not have started. It has none once it is older than the grace period and
 * its base branch requires no check; until then `ciWaitUntil` says when that is. One GitHub listed
 * more checks for than it returned is pending.
 */
export function checkStateOf(
  runs: readonly CheckRun[],
  status: z.infer<typeof combinedStatusSchema>,
  complete = true,
  noCi?: NoCiFacts,
): { checks: CheckState; ciWaitUntil?: number; bugbot: BugbotReview } {
  const others = runs.filter((run) => !isBugbot(run));
  const states: CheckState[] = others.map((run) =>
    run.status !== "completed" ? "pending" : PASSING.has(run.conclusion ?? "") ? "success" : "failure",
  );
  if (status.total_count > 0) states.push(status.state === "success" ? "success" : status.state === "pending" ? "pending" : "failure");
  if (!complete) states.push("pending");
  const waitUntil = states.length === 0 && noCi !== undefined && noCi.required.length === 0 ? noCi.pushedAt + noCi.graceMs : undefined;
  const unreported = waitUntil !== undefined && noCi!.now >= waitUntil;
  const checks: CheckState = states.includes("failure") ? "failure" : unreported ? "none" : states.length === 0 || states.includes("pending") ? "pending" : "success";
  return { checks, ...(waitUntil !== undefined && !unreported && { ciWaitUntil: waitUntil }), bugbot: bugbotReviewOf(runs) };
}

/** Whether no check but Bugbot's reported on the commit; only then is it worth asking whether the repo has CI. */
const nothingReported = (report: { runs: readonly CheckRun[]; status: { total_count: number }; complete: boolean }) =>
  report.complete && report.runs.every(isBugbot) && report.status.total_count === 0;

const branchProtectionSchema = z.object({
  protection: z
    .object({ required_status_checks: z.object({ contexts: z.array(z.string()).default([]), checks: z.array(z.object({ context: z.string() })).default([]) }).nullable().optional() })
    .optional(),
});
const branchRulesSchema = z.array(
  z.object({ type: z.string(), parameters: z.object({ required_status_checks: z.array(z.object({ context: z.string() })).optional() }).optional() }),
);

/** The status checks a branch's protection and its rulesets require, from what the App may read. */
export function requiredChecksOf(protection: unknown, rules: unknown): string[] {
  const required = branchProtectionSchema.safeParse(protection).data?.protection?.required_status_checks;
  const fromRules = (branchRulesSchema.safeParse(rules).data ?? []).filter((r) => r.type === "required_status_checks").flatMap((r) => r.parameters?.required_status_checks ?? []);
  return [...new Set([...(required?.contexts ?? []), ...(required?.checks ?? []).map((c) => c.context), ...fromRules.map((c) => c.context)])];
}

/** How checkState tells a repo without CI from CI that has not started; `seenAt` is when the factory first saw the head. Without `baseRef` it never says none. */
export type CheckStateOptions = { baseRef?: string; seenAt?: number; graceMs?: number; now?: number };

const statusesSchema = combinedStatusSchema.extend({
  statuses: z.array(z.object({ context: z.string(), state: z.string(), target_url: z.string().nullish(), description: z.string().nullish() })).default([]),
});

/** A GitHub Actions run; the check runs of its jobs are in its check suite. */
export type WorkflowRun = { id: number; suite: number | null; attempt: number; completed: boolean };
const workflowRunsSchema = z.object({
  workflow_runs: z.array(z.object({ id: z.number().int(), check_suite_id: z.number().int().nullish(), run_attempt: z.number().int().nullish(), status: z.string().nullable() })),
});

const jobsSchema = z.object({ jobs: z.array(z.object({ id: z.number().int(), name: z.string(), conclusion: z.string().nullable() })) });

const LOG_TIMEOUT_MS = 30_000;
/** How much of a log's end is kept while the rest streams by, and how long a log is given up on. */
export const LOG_TAIL_BYTES = 256 * 1024;
const LOG_MAX_BYTES = 100 * 1024 * 1024;

/** The end of a response, whole lines only; null for one too long to read through. */
export async function tailOf(res: Response, keep = LOG_TAIL_BYTES, max = LOG_MAX_BYTES): Promise<string | null> {
  if (!res.body) return null;
  const reader = res.body.getReader();
  let chunks: Uint8Array[] = [];
  let held = 0;
  let read = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    read += value.length;
    if (read > max) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
    held += value.length;
    if (held > 2 * keep) {
      const end = Buffer.concat(chunks).subarray(-keep);
      chunks = [end];
      held = end.length;
    }
  }
  const text = Buffer.concat(chunks).subarray(-keep).toString("utf8");
  // The first line is cut anywhere, a secret's middle included.
  return read > keep ? text.slice(text.indexOf("\n") + 1) : text;
}

/** The failed check runs and commit statuses with what each reports, Bugbot's run aside; a name reported twice is kept once, its run first. */
export function failedDetailsOf(runs: readonly CheckRun[], status: z.infer<typeof statusesSchema>): FailedCheck[] {
  const failedRuns = runs
    .filter((run) => !isBugbot(run) && run.status === "completed" && !PASSING.has(run.conclusion ?? ""))
    .map((run) => ({ name: run.name, url: run.html_url ?? null, title: run.output?.title ?? null, summary: run.output?.summary ?? null, conclusion: run.conclusion, suite: run.check_suite?.id ?? null }));
  const statuses = status.statuses
    .filter((s) => s.state === "failure" || s.state === "error")
    .map((s) => ({ name: s.context, url: s.target_url ?? null, title: s.description ?? null, summary: null, conclusion: s.state }));
  const named = new Set(failedRuns.map((c) => c.name));
  return [...failedRuns, ...statuses.filter((s) => !named.has(s.name))];
}

/** The names of the failed check runs and commit statuses on a commit, Bugbot's run aside. */
export function failedChecksOf(runs: readonly CheckRun[], status: z.infer<typeof statusesSchema>): string[] {
  const failedRuns = runs.filter((run) => !isBugbot(run) && run.status === "completed" && !PASSING.has(run.conclusion ?? "")).map((run) => run.name);
  const statuses = status.statuses.filter((s) => s.state === "failure" || s.state === "error").map((s) => s.context);
  return [...new Set([...failedRuns, ...statuses])];
}

const MERGE_METHOD_FLAGS = { squash: "allow_squash_merge", merge: "allow_merge_commit", rebase: "allow_rebase_merge" } as const;

/** Squash when the repo allows it, else the first method it allows; a repo that hides its flags gets squash. */
export function mergeMethodOf(repo: Partial<Record<(typeof MERGE_METHOD_FLAGS)[MergeMethod], boolean>>): MergeMethod {
  const allowed = (Object.keys(MERGE_METHOD_FLAGS) as MergeMethod[]).filter((m) => repo[MERGE_METHOD_FLAGS[m]] !== false);
  return allowed[0] ?? "squash";
}

const SEVERITY = /\*\*(High|Medium|Low) Severity\*\*/;
const BUGBOT_LOGIN = /^cursor(\[bot\])?$/;

const threadsSchema = z.object({
  data: z.object({
    repository: z.object({
      pullRequest: z.object({
        reviewThreads: z.object({
          nodes: z.array(
            z.object({
              isResolved: z.boolean(),
              comments: z.object({ nodes: z.array(z.object({ author: z.object({ login: z.string() }).nullable(), body: z.string() })) }),
            }),
          ),
        }),
      }),
    }),
  }),
});

/** Bugbot's findings: its review threads, each with the severity its first comment states. */
export function bugbotFindingsOf(json: unknown): BugbotFinding[] {
  const { nodes } = threadsSchema.parse(json).data.repository.pullRequest.reviewThreads;
  return nodes.flatMap((thread) => {
    const first = thread.comments.nodes[0];
    const severity = first && BUGBOT_LOGIN.test(first.author?.login ?? "") ? SEVERITY.exec(first.body)?.[1] : undefined;
    return severity ? [{ severity: severity.toLowerCase() as BugbotFinding["severity"], resolved: thread.isResolved }] : [];
  });
}

const THREADS_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewThreads(first: 100) { nodes { isResolved comments(first: 1) { nodes { author { login } body } } } }
    }
  }
}`;

/** 3000 files, the most GitHub lists for a pull request. */
const FILE_PAGES = 30;
/** Whole files looked through at once, and how many of them are remembered as clean. */
const BLOBS_AT_ONCE = 5;
const CLEAN_BLOBS = 2000;
const CHECK_PAGES = 10;

export function pullsClient({ api, tokens }: { api: string; tokens: TokenSource }) {
  // A cached token GitHub stops accepting (revoked, or the installation changed) is dropped and
  // minted again once; a second 401 is a real failure.
  async function request(repo: RepoName, method: string, path: string, options?: Parameters<typeof githubRequest>[4]) {
    const token = await tokens.get(repo);
    try {
      return await githubRequest(api, token, method, path, options);
    } catch (error) {
      if (!(error instanceof GitHubError && error.status === 401)) throw error;
      tokens.evict(repo, token);
      return githubRequest(api, await tokens.get(repo), method, path, options);
    }
  }

  /** Pages a commit list until it holds `total_count` items; `complete` is false when it never got there. */
  async function pages<T>(repo: RepoName, path: string, parse: (json: unknown) => { total: number; items: T[] }) {
    const items: T[] = [];
    let total = 0;
    for (let page = 1; page <= CHECK_PAGES; page++) {
      const batch = parse((await request(repo, "GET", `${path}?per_page=100&page=${page}`)).json);
      total = batch.total;
      items.push(...batch.items);
      if (items.length >= total || batch.items.length === 0) break;
    }
    return { items, complete: items.length >= total };
  }

  /** The commit a merged PR landed as, from its "merged" event; null when GitHub lists none. */
  async function mergedCommitOf(repo: RepoName, number: number): Promise<string | null> {
    const { json } = await request(repo, "GET", `/repos/${repo}/issues/${number}/events?per_page=100`);
    const events = z.array(z.object({ event: z.string(), commit_id: z.string().nullable().optional() })).parse(json);
    return events.findLast((e) => e.event === "merged")?.commit_id ?? null;
  }

  /** Every check run and commit status on a commit, all pages, without the factory's own check run. */
  async function commitReport(repo: RepoName, sha: string) {
    let combined: z.infer<typeof statusesSchema> = { state: "pending", total_count: 0, statuses: [] };
    const [runs, statuses] = await Promise.all([
      pages(repo, `/repos/${repo}/commits/${sha}/check-runs`, (json) => {
        const { total_count, check_runs } = checkRunsSchema.parse(json);
        return { total: total_count, items: check_runs };
      }),
      pages(repo, `/repos/${repo}/commits/${sha}/status`, (json) => {
        combined = statusesSchema.parse(json);
        return { total: combined.total_count, items: combined.statuses };
      }),
    ]);
    return { runs: runs.items.filter((run) => !isOurs(run)), status: { ...combined, statuses: statuses.items }, complete: runs.complete && statuses.complete };
  }

  /** The checks the base branch requires. Branch protection and rulesets the App can't read (403, 404) count as requiring none. */
  async function requiredStatusChecks(repo: RepoName, baseRef: string) {
    const branch = encodeURIComponent(baseRef);
    const [protection, rules] = await Promise.all([
      request(repo, "GET", `/repos/${repo}/branches/${branch}`, { allow: [403, 404] }),
      request(repo, "GET", `/repos/${repo}/rules/branches/${branch}`, { allow: [403, 404] }),
    ]);
    return requiredChecksOf(protection.status === 200 ? protection.json : null, rules.status === 200 ? rules.json : null);
  }

  /** When the commit was made, or when the factory first saw it if that is later, since a pushed commit can be older than its push. */
  async function pushedAt(repo: RepoName, sha: string, seenAt: number | undefined) {
    const { json } = await request(repo, "GET", `/repos/${repo}/git/commits/${sha}`);
    const committed = Date.parse(z.object({ committer: z.object({ date: z.string() }) }).parse(json).committer.date);
    return Math.max(committed, seenAt ?? 0);
  }

  async function filesOf(url: string): Promise<PullFile[]> {
    const { repo, number } = parsePullUrl(url);
    const files: PullFile[] = [];
    for (let page = 1; page <= FILE_PAGES; page++) {
      const { json } = await request(repo, "GET", `/repos/${repo}/pulls/${number}/files?per_page=100&page=${page}`);
      const batch = z.array(fileSchema).parse(json);
      files.push(...batch);
      if (batch.length < 100) break;
    }
    return files;
  }

  /** Blobs without a secret; a blob never changes, so a pull request read again asks for none twice. */
  const cleanBlobs = new Set<string>();

  /**
   * The secrets a pull request's files add. A diff GitHub left out or cut short is made up for by
   * the whole file; a file that can't be read either is named, never taken for clean.
   */
  async function secretsIn(repo: RepoName, files: readonly PullFile[]): Promise<PullSecrets> {
    const added: AddedFile[] = [];
    const whole: PullFile[] = [];
    const unread: string[] = files.length >= FILE_PAGES * 100 ? ["the files past the 3000 GitHub lists"] : [];
    for (const file of files) {
      if (file.status === "removed") continue;
      const lines = file.patch === undefined ? [] : addedInPatch(file.patch);
      added.push({ path: file.filename, lines });
      if (lines.length < file.additions && !(file.sha && cleanBlobs.has(file.sha))) whole.push(file);
    }
    const findings = findSecrets(added);
    for (let i = 0; i < whole.length; i += BLOBS_AT_ONCE) {
      await Promise.all(
        whole.slice(i, i + BLOBS_AT_ONCE).map(async ({ filename, sha }) => {
          const text = sha ? await blobText(repo, sha) : null;
          if (text === null) return void unread.push(filename);
          // The rule for .env files looked at every path above.
          const found = findSecrets([wholeFile(filename, text)]).filter((f) => f.line !== null);
          findings.push(...found.filter((f) => !findings.some((g) => g.path === f.path && g.line === f.line && g.kind === f.kind)));
          if (found.length === 0 && cleanBlobs.size < CLEAN_BLOBS) cleanBlobs.add(sha!);
        }),
      );
    }
    return pullSecrets(findings, unread.sort());
  }

  /** Null when GitHub doesn't give it: it is gone, or over its limit of 100 MB. */
  async function blobText(repo: RepoName, sha: string): Promise<string | null> {
    const { status, json } = await request(repo, "GET", `/repos/${repo}/git/blobs/${sha}`, { allow: [403, 404, 422] });
    const blob = z.object({ content: z.string(), encoding: z.literal("base64") }).safeParse(json);
    return status === 200 && blob.success ? Buffer.from(blob.data.content, "base64").toString("utf8") : null;
  }

  return {
    async pullRequest(url: string): Promise<PullRequest> {
      const { repo, number } = parsePullUrl(url);
      const { json } = await request(repo, "GET", `/repos/${repo}/pulls/${number}`);
      const pull = pullSchema.extend({ mergeable: z.boolean().nullable(), base: z.object({ ref: z.string() }), title: z.string() }).parse(json);
      return { state: stateOf(pull), mergeable: mergeableOf(pull.mergeable), headSha: pull.head.sha, baseRef: pull.base.ref, title: pull.title };
    },

    async pullsForHead(repo: RepoName, branch: string): Promise<HeadPull[]> {
      const query = new URLSearchParams({ head: `${repo.split("/")[0]}:${branch}`, state: "all", per_page: "100" });
      const { json } = await request(repo, "GET", `/repos/${repo}/pulls?${query}`);
      return z
        .array(pullSchema)
        .parse(json)
        .map((pull) => ({
          state: stateOf(pull),
          headSha: pull.head.sha,
          mergedAt: pull.merged_at ? new Date(pull.merged_at) : null,
          closedAt: pull.closed_at ? new Date(pull.closed_at) : null,
        }));
    },

    /** The branch's open PR, else its latest merged one; null when it has neither. */
    async pullRequestForBranch(repo: RepoName, branch: string): Promise<BranchPull | null> {
      const query = new URLSearchParams({ head: `${repo.split("/")[0]}:${branch}`, state: "all", per_page: "100" });
      const { json } = await request(repo, "GET", `/repos/${repo}/pulls?${query}`);
      const pulls = z
        .array(pullSchema.extend({ html_url: z.string() }))
        .parse(json)
        .map((pull) => ({ url: pull.html_url, state: stateOf(pull), mergedAt: pull.merged_at ?? "" }));
      const open = pulls.find((p) => p.state === "open");
      if (open) return { url: open.url, state: "open" };
      const merged = pulls.filter((p) => p.state === "merged").sort((a, b) => b.mergedAt.localeCompare(a.mergedAt))[0];
      return merged ? { url: merged.url, state: "merged" } : null;
    },

    async pullDetail(url: string): Promise<PullDetail> {
      const { repo, number } = parsePullUrl(url);
      const { json } = await request(repo, "GET", `/repos/${repo}/pulls/${number}`);
      const pull = pullSchema.extend({ mergeable: z.boolean().nullable(), base: z.object({ ref: z.string() }) }).parse(json);
      return { state: stateOf(pull), mergeable: mergeableOf(pull.mergeable), headSha: pull.head.sha, baseRef: pull.base.ref };
    },

    /** A file's text at a branch or commit, or null when it has none there. */
    async fileAt(repo: RepoName, path: string, ref: string): Promise<string | null> {
      const { status, json } = await request(repo, "GET", `/repos/${repo}/contents/${path}?ref=${encodeURIComponent(ref)}`, { allow: [404] });
      if (status === 404) return null;
      return Buffer.from(z.object({ content: z.string() }).parse(json).content, "base64").toString("utf8");
    },

    async pullFiles(url: string): Promise<ChangedFile[]> {
      return (await filesOf(url)).map(changedFile);
    },

    /** The changed files, and whether what they add holds a secret. Their text goes no further than this. */
    async pullChanges(url: string): Promise<{ files: ChangedFile[]; secrets: PullSecrets }> {
      const files = await filesOf(url);
      return { files: files.map(changedFile), secrets: await secretsIn(parsePullUrl(url).repo, files) };
    },

    async checkState(repo: RepoName, sha: string, { baseRef, seenAt, graceMs = DEFAULT_NO_CI_GRACE_MS, now = Date.now() }: CheckStateOptions = {}) {
      const report = await commitReport(repo, sha);
      // Without the base branch its required checks are unknown, so an empty report stays pending.
      if (!nothingReported(report) || !baseRef) return checkStateOf(report.runs, report.status, report.complete);
      const [pushed, required] = await Promise.all([pushedAt(repo, sha, seenAt), requiredStatusChecks(repo, baseRef)]);
      return checkStateOf(report.runs, report.status, report.complete, { pushedAt: pushed, now, graceMs, required });
    },

    /** Whether Bugbot has a check run on the PR's head, in any state. */
    async bugbotRan(url: string): Promise<boolean> {
      const { repo, number } = parsePullUrl(url);
      const { json } = await request(repo, "GET", `/repos/${repo}/pulls/${number}`);
      const head = pullSchema.parse(json).head.sha;
      return (await commitReport(repo, head)).runs.some(isBugbot);
    },

    async bugbotFindings(url: string): Promise<BugbotFinding[]> {
      const { repo, number } = parsePullUrl(url);
      const [owner, name] = repo.split("/");
      const { json } = await request(repo, "POST", "/graphql", { body: { query: THREADS_QUERY, variables: { owner, name, number } } });
      const errors = z.object({ errors: z.array(z.object({ message: z.string() })) }).safeParse(json);
      if (errors.success) throw new Error(`GitHub GraphQL: ${errors.data.errors.map((e) => e.message).join("; ")}`);
      return bugbotFindingsOf(json);
    },

    /** `sha` pins the head, so a push since the decision makes GitHub refuse the merge. */
    async mergePull(url: string, headSha: string, { method = "squash", title, message }: MergeOptions = {}): Promise<MergeResult> {
      const { repo, number } = parsePullUrl(url);
      const { status, json } = await request(repo, "PUT", `/repos/${repo}/pulls/${number}/merge`, {
        body: { merge_method: method, sha: headSha, ...(title && { commit_title: title }), ...(message && { commit_message: message }) },
        allow: [403, 404, 405, 409],
      });
      if (status === 403 || status === 404) return { kind: "forbidden", message: messageOf(json) || `GitHub answered ${status}` };
      if (status === 405) return { kind: "not_mergeable", message: messageOf(json) };
      if (status === 409) return { kind: "head_moved", message: messageOf(json) };
      return { kind: "merged", sha: z.object({ sha: z.string() }).parse(json).sha };
    },

    async mergeCandidate(url: string): Promise<MergeCandidate> {
      const { repo, number } = parsePullUrl(url);
      const { json } = await request(repo, "GET", `/repos/${repo}/pulls/${number}`);
      const pull = pullSchema
        .extend({
          base: z.object({ ref: z.string() }),
          title: z.string(),
          commits: z.number().int(),
          // API version 2026-03-10 dropped it; a merged PR's "merged" event still carries the commit.
          merge_commit_sha: z.string().nullish(),
          merged_by: z.object({ login: z.string(), type: z.string() }).nullable().optional(),
        })
        .parse(json);
      const state = stateOf(pull);
      return {
        state,
        headSha: pull.head.sha,
        baseRef: pull.base.ref,
        title: pull.title,
        number,
        commits: Math.max(1, pull.commits),
        mergeCommitSha: state === "merged" ? (pull.merge_commit_sha ?? (await mergedCommitOf(repo, number))) : null,
        mergedByBot: pull.merged_by?.type === "Bot",
      };
    },

    /** The merge method to use, and whether the token may push at all, a cheap probe before a merge. */
    async repoMerging(repo: RepoName): Promise<RepoMerging> {
      const { json } = await request(repo, "GET", `/repos/${repo}`);
      const flags = z
        .object({
          allow_squash_merge: z.boolean().optional(),
          allow_merge_commit: z.boolean().optional(),
          allow_rebase_merge: z.boolean().optional(),
          permissions: z.object({ push: z.boolean().optional(), pull: z.boolean().optional() }).optional(),
        })
        .parse(json);
      // GitHub can answer an installation token's read with every permission false, pull included,
      // though the token just read the repo: such an object says nothing about the token, whose
      // contents grant is what a merge needs. A merge it cannot make is refused, and handed over, then.
      const describesToken = flags.permissions?.pull !== false;
      return { method: mergeMethodOf(flags), canPush: !describesToken || flags.permissions?.push !== false };
    },

    /** The commit's checks with the names of those that failed, Bugbot's run aside. */
    async commitChecks(repo: RepoName, sha: string): Promise<{ checks: CheckState; failed: string[] }> {
      const { runs, status, complete } = await commitReport(repo, sha);
      return { checks: checkStateOf(runs, status, complete).checks, failed: failedChecksOf(runs, status) };
    },

    /**
     * What failed on the commit, each check with its link and what it reports. With `requiredOnly`
     * and a base branch that requires checks, only those; a base branch that requires none counts every failure.
     */
    async failedChecks(repo: RepoName, sha: string, { baseRef }: { baseRef?: string } = {}): Promise<{ checks: CheckState; failed: FailedCheck[] }> {
      const { runs, status, complete } = await commitReport(repo, sha);
      const all = failedDetailsOf(runs, status);
      const required = baseRef ? await requiredStatusChecks(repo, baseRef) : [];
      const failed = required.length > 0 ? all.filter((c) => required.includes(c.name)) : all;
      return { checks: checkStateOf(runs, status, complete).checks, failed };
    },

    /** What failed so far on a PR's head, required or not, and where Bugbot's run on it stands. */
    async headTrouble(repo: RepoName, sha: string): Promise<{ failed: FailedCheck[]; bugbot: BugbotReview }> {
      const { runs, status } = await commitReport(repo, sha);
      return { failed: failedDetailsOf(runs, status), bugbot: bugbotReviewOf(runs) };
    },

    /** The commit's GitHub Actions runs, each at its latest attempt; none when the App may not read Actions. */
    async workflowRuns(repo: RepoName, sha: string): Promise<WorkflowRun[]> {
      const { status, json } = await request(repo, "GET", `/repos/${repo}/actions/runs?head_sha=${sha}&per_page=100`, { allow: [403, 404] });
      if (status !== 200) return [];
      return workflowRunsSchema.parse(json).workflow_runs.map((r) => ({ id: r.id, suite: r.check_suite_id ?? null, attempt: r.run_attempt ?? 1, completed: r.status === "completed" }));
    },

    /**
     * The end of the log of a run's failed job, by the check's name; null when there is none to read.
     * GitHub answers with a signed link to its storage, which is fetched without the App's token.
     */
    async failedJobLog(repo: RepoName, run: number, name: string): Promise<string | null> {
      const listed = await request(repo, "GET", `/repos/${repo}/actions/runs/${run}/jobs?filter=latest&per_page=100`, { allow: [403, 404] });
      if (listed.status !== 200) return null;
      const job = jobsSchema.parse(listed.json).jobs.find((j) => j.name === name && !PASSING.has(j.conclusion ?? ""));
      if (!job) return null;
      const signal = AbortSignal.timeout(LOG_TIMEOUT_MS);
      const asked = await fetch(`${api}/repos/${repo}/actions/jobs/${job.id}/logs`, {
        headers: { authorization: `Bearer ${await tokens.get(repo)}`, "user-agent": "projecthub-factory", "x-github-api-version": GITHUB_API_VERSION },
        redirect: "manual",
        signal,
      });
      const link = asked.headers.get("location");
      await asked.body?.cancel();
      if (asked.status !== 302 || !link) return null;
      const res = await fetch(link, { signal });
      return res.ok ? tailOf(res) : null;
    },

    /** Runs a workflow run's failed jobs again; false when GitHub won't: no Actions write permission, or a run too old or not made of jobs. */
    async rerunFailed(repo: RepoName, run: number): Promise<boolean> {
      const { status } = await request(repo, "POST", `/repos/${repo}/actions/runs/${run}/rerun-failed-jobs`, { allow: [403, 404, 409, 422] });
      return status < 300;
    },

    /** The commit a branch points at now; null when the branch does not exist. */
    async branchTip(repo: RepoName, branch: string): Promise<string | null> {
      const { status, json } = await request(repo, "GET", `/repos/${repo}/git/ref/heads/${branch.split("/").map(encodeURIComponent).join("/")}`, { allow: [404] });
      return status === 200 ? z.object({ object: z.object({ sha: z.string() }) }).parse(json).object.sha : null;
    },

    /** The author and message of a commit, for a task about it. */
    async commitInfo(repo: RepoName, sha: string): Promise<{ author: string | null; message: string }> {
      const { json } = await request(repo, "GET", `/repos/${repo}/commits/${sha}`);
      const commit = z.object({ author: z.object({ login: z.string() }).nullish(), commit: z.object({ message: z.string(), author: z.object({ name: z.string() }).nullish() }) }).parse(json);
      return { author: commit.author?.login ?? commit.commit.author?.name ?? null, message: commit.commit.message };
    },

    /** Puts the agent's confidence on a commit as a finished, neutral check run; a newer one replaces it on the PR. False when the App may not write checks or the commit is gone. */
    async postConfidence(repo: RepoName, sha: string, output: { title: string; summary: string }): Promise<boolean> {
      const { status } = await request(repo, "POST", `/repos/${repo}/check-runs`, {
        body: { name: CONFIDENCE_CHECK.name, external_id: CONFIDENCE_CHECK.externalId, head_sha: sha, status: "completed", conclusion: "neutral", output },
        allow: [403, 404, 422],
      });
      return status < 300;
    },

    /** Creates or edits the one comment on the PR that carries `marker`, so a decision is never posted twice. */
    async upsertComment(url: string, marker: string, body: string): Promise<CommentWrite> {
      const { repo, number } = parsePullUrl(url);
      const commentSchema = z.array(z.object({ id: z.number(), body: z.string().nullable().optional() }));
      for (let page = 1; page <= FILE_PAGES; page++) {
        const { json } = await request(repo, "GET", `/repos/${repo}/issues/${number}/comments?per_page=100&page=${page}`);
        const batch = commentSchema.parse(json);
        const ours = batch.find((c) => c.body?.includes(marker));
        if (ours) {
          if (ours.body === body) return "unchanged";
          await request(repo, "PATCH", `/repos/${repo}/issues/comments/${ours.id}`, { body: { body } });
          return "updated";
        }
        if (batch.length < 100) break;
      }
      await request(repo, "POST", `/repos/${repo}/issues/${number}/comments`, { body: { body } });
      return "created";
    },

    /** Closes the PR unmerged; closing one already closed changes nothing. */
    async closePull(url: string): Promise<void> {
      const { repo, number } = parsePullUrl(url);
      await request(repo, "PATCH", `/repos/${repo}/pulls/${number}`, { body: { state: "closed" } });
    },

    /** The inline comments of one review, in the order GitHub lists them. */
    async reviewComments(url: string, reviewId: number): Promise<ReviewComment[]> {
      const { repo, number } = parsePullUrl(url);
      const { json } = await request(repo, "GET", `/repos/${repo}/pulls/${number}/reviews/${reviewId}/comments?per_page=100`);
      return z
        .array(z.object({ path: z.string(), line: z.number().nullable().optional(), original_line: z.number().nullable().optional(), body: z.string() }))
        .parse(json)
        .map((c) => ({ path: c.path, line: c.line ?? c.original_line ?? null, body: c.body }));
    },

    /** Opens a PR, or returns the open one GitHub already has for the branch. */
    async createPull(repo: RepoName, pull: { title: string; head: string; base: string; body: string }): Promise<{ url: string }> {
      const { status, json } = await request(repo, "POST", `/repos/${repo}/pulls`, { body: pull, allow: [422] });
      if (status !== 422) return { url: z.object({ html_url: z.string() }).parse(json).html_url };
      const query = new URLSearchParams({ head: `${repo.split("/")[0]}:${pull.head}`, state: "open" });
      const existing = z.array(z.object({ html_url: z.string() })).parse((await request(repo, "GET", `/repos/${repo}/pulls?${query}`)).json)[0];
      if (!existing) throw new GitHubError(`GitHub POST /repos/${repo}/pulls answered 422: ${messageOf(json)}`, 422);
      return { url: existing.html_url };
    },
  };
}

export type PullsClient = ReturnType<typeof pullsClient>;

export const github: PullsClient = pullsClient({ api: GITHUB_API, tokens: installationTokens });
