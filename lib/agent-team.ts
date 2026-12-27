import { z } from "zod";
import type { Harness } from "./harness";
import type { HarnessChoice } from "./settings";

// Several agents on one task, chosen per task. The job's own thread is the writer; it hands its
// commit to a reviewer and then to a tester, one after the other, in the same worktree and on the
// same branch, and either can send it back (playbooks/agent-team.md). Both run as the writer's
// subagents, so stops, cost and the agent tree cover them as they do any other. The writer reports
// what each said about which commit, and lib/merge-decision.ts merges only a head that both passed.
// Pure, so the form, the runner and the regressions share it.

export const TEAM_ROLES = ["writer", "reviewer", "tester"] as const;
export type TeamRole = (typeof TEAM_ROLES)[number];
export const ROLE_LABELS: Record<TeamRole, string> = { writer: "Writer", reviewer: "Reviewer", tester: "Tester" };

const memberSchema = z.object({ provider: z.string().trim().min(1).max(200), model: z.string().trim().min(1).max(200) });
/** The harness and model each role runs on. Two roles may share a model: they are still separate agents. */
export const agentTeamSchema = z.object({ writer: memberSchema, reviewer: memberSchema, tester: memberSchema });
export type AgentTeam = z.infer<typeof agentTeamSchema>;

/** The roles that check the writer's commit, in the order they get it. */
export const CHECKING_ROLES = ["reviewer", "tester"] as const satisfies readonly TeamRole[];

/** What a checking role last said, as the pr report's assessment carries it. */
export const teamVerdictSchema = z.object({
  role: z.enum(CHECKING_ROLES),
  model: z.string().min(1).max(200).describe("The model slug it ran on."),
  sha: z
    .string()
    .regex(/^[0-9a-f]{40}$/, "sha is the full 40-character commit")
    .describe("The full commit it checked."),
  passed: z.boolean(),
  summary: z.string().min(1).max(1000).describe("What it checked and found, in one to three sentences."),
});
export type TeamVerdict = z.infer<typeof teamVerdictSchema>;

/** Compared field by field, since jsonb doesn't keep the order of keys. */
export const sameTeam = (a: AgentTeam | null | undefined, b: AgentTeam | null | undefined) =>
  TEAM_ROLES.every((role) => a?.[role].provider === b?.[role].provider && a?.[role].model === b?.[role].model);

/** Whether an enabled harness the machines report has this model. */
export const reportsModel = (harnesses: readonly Harness[] | null, { provider, model }: HarnessChoice) =>
  harnesses?.find((h) => h.id === provider && h.enabled)?.models.some((m) => m.slug === model) ?? false;

/** Why these roles can't run on what the machines report, one line each. */
export const teamProblems = (team: AgentTeam, harnesses: readonly Harness[] | null): string[] =>
  TEAM_ROLES.filter((role) => !reportsModel(harnesses, team[role])).map((role) => `No machine reports the ${role}'s model ${team[role].model} on an enabled harness ${team[role].provider}.`);

/** What a new team starts as where a harness has these; a role it has none for gets its first model. */
const PREFERRED: Record<TeamRole, RegExp> = { writer: /sonnet/i, reviewer: /opus/i, tester: /haiku/i };

/** The team the form starts from, on one harness: the one that has most of the preferred models. Null when none reports a model. */
export function defaultTeam(harnesses: readonly Harness[]): AgentTeam | null {
  const preferred = (h: Harness, role: TeamRole) => h.models.find((m) => PREFERRED[role].test(m.slug));
  const fit = (h: Harness) => TEAM_ROLES.filter((role) => preferred(h, role)).length;
  const [harness] = harnesses.filter((h) => h.enabled && h.models.length > 0).sort((a, b) => fit(b) - fit(a));
  if (!harness) return null;
  const pick = (role: TeamRole) => ({ provider: harness.id, model: (preferred(harness, role) ?? harness.models[0]!).slug });
  return { writer: pick("writer"), reviewer: pick("reviewer"), tester: pick("tester") };
}

const short = (sha: string) => sha.slice(0, 7);

/** Why a team hasn't passed the PR at `headSha`, one plain reason per role; none for a job without a team. */
export function teamReasons(team: AgentTeam | null | undefined, verdicts: readonly TeamVerdict[] | undefined, headSha: string): string[] {
  if (!team) return [];
  return CHECKING_ROLES.flatMap((role) => {
    const verdict = verdicts?.findLast((v) => v.role === role);
    if (!verdict) return [`The agent reported no verdict from the ${role}.`];
    if (!verdict.passed) return [`The ${role} didn't pass it: ${verdict.summary}`];
    if (verdict.sha !== headSha) return [`The ${role} checked ${short(verdict.sha)}, not the latest commit ${short(headSha)}.`];
    if (verdict.model !== team[role].model) return [`The ${role} ran on ${verdict.model}, not ${team[role].model}.`];
    return [];
  });
}
