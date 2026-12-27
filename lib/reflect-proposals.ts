import { z } from "zod";
import { MIN_JOBS_PER_PROPOSAL } from "./reflect";
import { isProtectedPath, normalizePath, PROTECTED_PATHS } from "./protected-paths";

// What the reflecting agent's report proposes, checked before anyone files a task from it. The
// report carries the proposals in one fenced block, so the checks read data, not prose. Pure, so
// the proposal script and the regressions share the rules.

export const PROPOSALS_FENCE = "reflect-proposals";

export const proposalSchema = z.object({
  title: z.string().trim().min(8).max(120),
  /** Keys of the jobs in the packet that show the problem. */
  jobs: z.array(z.string().trim().min(1)).min(1).max(20),
  /** Files the change edits, from the repository root. */
  files: z.array(z.string().trim().min(1)).min(1).max(10),
  cause: z.string().trim().min(1).max(1500),
  change: z.string().trim().min(1).max(4000),
  /** Which outcome should move and which job would have gone differently. */
  verify: z.string().trim().min(1).max(1500),
  confidence: z.enum(["high", "medium", "low"]),
});
export type Proposal = z.infer<typeof proposalSchema>;

export type Rejected = { title: string; reasons: string[] };
export type Checked = { accepted: Proposal[]; rejected: Rejected[] } | { error: string };

/** Places a proposal may not edit besides the protected files: what the checks run, and what migrations order. */
const UNPROPOSABLE_PREFIXES = [".github/", ".factory/", "drizzle/", ".env"];
const UNPROPOSABLE_FILES = ["package.json", "bun.lock", ".claude/settings.json"];

/** Why a proposal may not edit this path; null when it may. */
export function pathRefusal(path: string): string | null {
  const normal = normalizePath(path);
  if (normal.startsWith("/") || /^[A-Za-z]:/.test(normal) || normal.split("/").includes("..")) return `${path} is not a path inside the repository.`;
  if (isProtectedPath(normal)) return `${normal} holds the agents to account; only the owner changes it.`;
  if (UNPROPOSABLE_FILES.includes(normal) || UNPROPOSABLE_PREFIXES.some((p) => normal.startsWith(p))) return `${normal} sets what the checks run or in what order the database changes; only the owner changes it.`;
  return null;
}

const FENCE = new RegExp("```" + PROPOSALS_FENCE + "[^\\S\\n]*\\n([\\s\\S]*?)\\n```", "g");

/** The proposals block of a report; an error says why there is none to read. */
export function proposalsIn(report: string): { proposals: unknown[] } | { error: string } {
  const blocks = [...report.matchAll(FENCE)];
  if (blocks.length === 0) return { error: `The report has no \`${PROPOSALS_FENCE}\` block. An empty one, [], says there is nothing to propose.` };
  if (blocks.length > 1) return { error: `The report has ${blocks.length} \`${PROPOSALS_FENCE}\` blocks; it needs exactly one.` };
  try {
    const parsed: unknown = JSON.parse(blocks[0]![1]!);
    return Array.isArray(parsed) ? { proposals: parsed } : { error: `The \`${PROPOSALS_FENCE}\` block is not a JSON array.` };
  } catch (error) {
    return { error: `The \`${PROPOSALS_FENCE}\` block is not JSON: ${error instanceof Error ? error.message : String(error)}` };
  }
}

/** The job keys a packet lists. */
export const packetKeys = (packet: string) => new Set([...packet.matchAll(/^### (\S+): /gm)].map((m) => m[1]!));

/** Splits a report's proposals into the ones a task may be filed from and the ones refused, each with why. */
export function checkReport(report: string, keys: ReadonlySet<string>): Checked {
  const block = proposalsIn(report);
  if ("error" in block) return block;
  const accepted: Proposal[] = [];
  const rejected: Rejected[] = [];
  const seen = new Set<string>();
  block.proposals.forEach((raw, index) => {
    const parsed = proposalSchema.safeParse(raw);
    if (!parsed.success) {
      const title = typeof (raw as { title?: unknown } | null)?.title === "string" ? (raw as { title: string }).title : `Proposal ${index + 1}`;
      rejected.push({ title, reasons: parsed.error.issues.map((i) => `${i.path.join(".") || "proposal"}: ${i.message}`) });
      return;
    }
    const p = parsed.data;
    const reasons: string[] = [];
    const jobs = new Set(p.jobs);
    if (jobs.size < MIN_JOBS_PER_PROPOSAL) reasons.push(`Only ${jobs.size} job${jobs.size === 1 ? "" : "s"} behind it; it needs ${MIN_JOBS_PER_PROPOSAL}. That makes it an observation.`);
    for (const job of jobs) if (!keys.has(job)) reasons.push(`${job} is not in the packet.`);
    for (const file of p.files) {
      const refusal = pathRefusal(file);
      if (refusal) reasons.push(refusal);
    }
    if (p.confidence === "low") reasons.push("Confidence is low; a low-confidence idea is an observation.");
    if (seen.has(p.title.toLowerCase())) reasons.push("Another proposal has the same title.");
    seen.add(p.title.toLowerCase());
    if (reasons.length > 0) rejected.push({ title: p.title, reasons });
    else accepted.push({ ...p, jobs: [...jobs], files: p.files.map(normalizePath) });
  });
  return { accepted, rejected };
}

export type TaskDraft = { title: string; kind: "chore"; description: string; doneWhen: string };

/** The task the owner files for an accepted proposal: what to change, where, and the limits the run works under. */
export function taskDraft(p: Proposal): TaskDraft {
  const description = [
    "A change the factory proposed to itself after looking back over jobs that went wrong. The owner approved filing it.",
    "",
    "## Why",
    p.cause,
    "",
    `Jobs that show it: ${p.jobs.join(", ")}.`,
    "",
    "## The change",
    p.change,
    "",
    "## Files",
    "Edit only these, and the regression that proves the change:",
    ...p.files.map((f) => `- \`${f}\``),
    "",
    "## Limits",
    "- Never edit a file that holds the agents to account:",
    ...PROTECTED_PATHS.map((f) => `  - \`${f}\``),
    "- Never loosen a rule in the factory playbook's Standing rules. Tightening one is fine.",
    "- The pull request goes to the owner for review, whatever the factory decides.",
    "",
    "## How to tell it worked",
    p.verify,
  ].join("\n");
  return {
    title: `Factory: ${p.title}`.slice(0, 200),
    kind: "chore",
    description,
    doneWhen: `${p.verify}\nA regression fails without the change and passes with it.`,
  };
}
