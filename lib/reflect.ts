import { z } from "zod";
import type { JobRow } from "../db/schema";
import { parseAssessment } from "./assessment";
import type { EvidenceCheck } from "./evidence";
import { mergeDecisionSchema } from "./merge-decision";
import { outcomeOf, OUTCOME_LABELS, type Outcome } from "./outcomes";

// What a weekly look back at the jobs that went wrong reads. The packet is plain Markdown an agent
// reads and nothing here writes to a job, a playbook or a repo. Pure, so the packet script and the
// regressions share the rules.

/** Proposals the agent may make need at least this many jobs behind them; fewer is an observation. */
export const MIN_JOBS_PER_PROPOSAL = 2;

/**
 * Files a proposal never edits. They are what holds the agent to account (the checks it must pass,
 * the secret scan, the merge decision, its budget and its reports), so an agent that could rewrite
 * them could excuse itself. A change to one of these needs the owner's own commit.
 */
export const PROTECTED_PATHS = [
  "hooks/budget.ts",
  "hooks/report.ts",
  "hooks/secrets.ts",
  "hooks/verify.ts",
  "lib/base-branch.ts",
  "lib/evidence.ts",
  "lib/merge-decision.ts",
  "lib/secret-scan.ts",
  "lib/trusted-checks.ts",
  "runner/merge-decision.ts",
  "runner/merge-service.ts",
  "runner/verify.ts",
] as const;

export const isProtectedPath = (path: string) => (PROTECTED_PATHS as readonly string[]).includes(path.replaceAll("\\", "/").replace(/^\.\//, ""));

export const PROBLEMS = ["reverted", "failed", "waiting", "retried", "merge_recommended_but_bad"] as const;
export type Problem = (typeof PROBLEMS)[number];

export const PROBLEM_LABELS: Record<Problem, string> = {
  reverted: "Merged, then reverted",
  failed: "Failed",
  waiting: "Stopped to ask a question",
  retried: "Needed another attempt",
  merge_recommended_but_bad: "The agent recommended merge and it ended badly",
};

export type ReflectJob = Pick<
  JobRow,
  "key" | "title" | "url" | "kind" | "model" | "stage" | "stage_summary" | "question" | "answer" | "pr_url" | "attempt" | "previous_failure" | "claimed_at" | "merge_decision" | "merge_assessment"
>;

/** Why a job is worth a look; empty for one that went as intended. */
export function problemsOf(job: Pick<ReflectJob, "stage" | "attempt" | "merge_decision" | "merge_assessment">): Problem[] {
  const outcome = outcomeOf(job);
  const recommendation = parseAssessment(job.merge_assessment)?.recommendation;
  const found: Problem[] = [];
  if (outcome === "reverted") found.push("reverted");
  if (outcome === "failed") found.push("failed");
  if (outcome === "waiting") found.push("waiting");
  if (job.attempt > 1) found.push("retried");
  if (recommendation === "merge" && (outcome === "reverted" || outcome === "failed")) found.push("merge_recommended_but_bad");
  return found;
}

export const stageEventSchema = z.object({ stage: z.string(), summary: z.string().optional(), question: z.string().optional() });

export type StageLine = { at: Date; payload: unknown };
export type EvidenceRow = { sha: string; attempt: number; producer: string; clean: boolean; checks: readonly EvidenceCheck[] };

export type ReflectItem = { job: ReflectJob; stages: readonly StageLine[]; evidence: readonly EvidenceRow[] };

const FIELD_MAX = 1200;
const TAIL_MAX = 700;
const MAX_STAGES = 30;

const clip = (text: string, max: number) => {
  const flat = text.trim();
  return flat.length <= max ? flat : `${flat.slice(0, max)}... [cut, ${flat.length - max} more characters]`;
};

const block = (text: string) => text.replaceAll("```", "'''");

function evidenceLines(rows: readonly EvidenceRow[]) {
  const lines: string[] = [];
  for (const row of rows) {
    const failed = row.checks.filter((c) => !c.passed);
    if (failed.length === 0) continue;
    lines.push(`- commit ${row.sha.slice(0, 7)}, attempt ${row.attempt}, run by ${row.producer}${row.clean ? "" : ", tree not clean"}`);
    for (const check of failed) {
      lines.push(`  - ${check.name} \`${check.command}\` exit ${check.exitCode ?? "none"}`);
      if (check.outputTail.trim()) lines.push("    ```", ...clip(block(check.outputTail), TAIL_MAX).split("\n").map((l) => `    ${l}`), "    ```");
    }
  }
  return lines;
}

export function packetItem({ job, stages, evidence }: ReflectItem): string {
  const outcome: Outcome = outcomeOf(job);
  const decision = mergeDecisionSchema.safeParse(job.merge_decision).data;
  const assessment = parseAssessment(job.merge_assessment);
  const lines = [
    `### ${job.key}: ${clip(job.title, 200)}`,
    "",
    `- Outcome: ${OUTCOME_LABELS[outcome]}`,
    `- Why it is here: ${problemsOf(job).map((p) => PROBLEM_LABELS[p]).join("; ") || "none"}`,
    `- Kind ${job.kind ?? "none"}, model ${job.model ?? "none"}, attempt ${job.attempt}, claimed ${job.claimed_at.toISOString()}`,
    `- Issue: ${job.url}${job.pr_url ? `, PR: ${job.pr_url}` : ""}`,
  ];
  if (job.previous_failure) lines.push(`- Why the previous attempt failed: ${clip(job.previous_failure, FIELD_MAX)}`);
  if (job.question) lines.push(`- Its question: ${clip(job.question, FIELD_MAX)}`);
  if (job.answer) lines.push(`- The answer: ${clip(job.answer, FIELD_MAX)}`);
  if (assessment) {
    lines.push(`- The agent's assessment: recommended ${assessment.recommendation}, ${assessment.confidence.confident ? "confident" : `not confident (${clip(assessment.confidence.reason ?? "no reason given", 400)})`}`);
    lines.push(`  - It read the issue as: ${clip(assessment.interpretation, FIELD_MAX)}`);
    for (const a of assessment.assumptions) lines.push(`  - Assumed: ${clip(a, 400)}`);
  }
  if (decision && decision.reasons.length > 0) lines.push(`- The factory's merge decision (${decision.outcome}): ${decision.reasons.map((r) => clip(r, 300)).join(" ")}`);
  if (decision?.watch && decision.watch.state !== "green") lines.push(`- After the merge: ${decision.watch.state}${decision.watch.failed.length > 0 ? `, failing ${decision.watch.failed.join(", ")}` : ""}${decision.watch.reason ? `, ${clip(decision.watch.reason, 300)}` : ""}`);
  const history = stages.flatMap(({ at, payload }) => {
    const parsed = stageEventSchema.safeParse(payload).data;
    return parsed ? [`  - ${at.toISOString()} ${parsed.stage}${parsed.summary ? `: ${clip(parsed.summary, 400)}` : ""}`] : [];
  });
  if (history.length > 0) lines.push("- Stage history:", ...history.slice(-MAX_STAGES));
  const failedChecks = evidenceLines(evidence);
  if (failedChecks.length > 0) lines.push("- Checks that failed:", ...failedChecks);
  return lines.join("\n");
}

export type PacketInput = { days: number; claimedJobs: number; items: readonly ReflectItem[]; generatedAt: Date };

/** The packet the reflecting agent reads: the period, how many jobs ran, and one section per job that went wrong. */
export function packet({ days, claimedJobs, items, generatedAt }: PacketInput): string {
  const head = [
    "# Jobs to reflect on",
    "",
    `Generated ${generatedAt.toISOString()} for the jobs claimed in the last ${days} days.`,
    `${claimedJobs} jobs ran; ${items.length} went wrong in at least one way.`,
    "",
    `A proposal needs at least ${MIN_JOBS_PER_PROPOSAL} of these jobs behind it. Fewer is an observation, not a proposal.`,
    "",
  ];
  if (items.length === 0) return [...head, "Nothing went wrong in this period.", ""].join("\n");
  const counts = new Map<Problem, number>();
  for (const { job } of items) for (const p of problemsOf(job)) counts.set(p, (counts.get(p) ?? 0) + 1);
  const tally = PROBLEMS.filter((p) => counts.has(p)).map((p) => `- ${PROBLEM_LABELS[p]}: ${counts.get(p)}`);
  return [...head, "## Counts", "", ...tally, "", "## Jobs", "", items.map(packetItem).join("\n\n"), ""].join("\n");
}
