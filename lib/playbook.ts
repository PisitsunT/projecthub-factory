import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ROLE_LABELS, TEAM_ROLES, type AgentTeam, type TeamRole } from "./agent-team";
import { DEFAULT_BASE } from "./base-branch";
import { BOX_HOME, boxPaths } from "./box-setup";
import type { Execution } from "./execution";
import type { JobHost } from "./host";
import { slashed } from "./platform";
import { teamPlaybook } from "./playbook-version";
import { checkoutPlaybooks, SANDBOX_PLAYBOOKS } from "./sandbox";
import { KIND_LABELS, type TaskKind } from "./task-kinds";

// The factory playbook ships with the factory, not with the target repo: a sandbox image holds it
// under SANDBOX_PLAYBOOKS, and a local thread runs on the runner's machine next to its checkout.

/** Where a repo may keep its own copy, as scripts/install-target.ts writes it. */
export const REPO_PLAYBOOK = ".agents/playbooks/factory.md";

/** The factory playbook's absolute path on the machine a job's thread runs on. */
export function factoryPlaybook(execution: Execution) {
  switch (execution) {
    case "modal":
      return `${SANDBOX_PLAYBOOKS}/factory.md`;
    case "box":
      return `${boxPaths(BOX_HOME).playbooks}/factory.md`;
    case "local":
      return slashed(join(checkoutPlaybooks(), "factory.md"));
    default: {
      const never: never = execution;
      throw new Error(`unknown execution ${String(never)}`);
    }
  }
}

/** Where a claimed job's thread runs: its recorded execution, else where its sandbox fields put it. */
export const jobExecution = (job: { execution: Execution | null; sandbox_id: string | null; sandbox_snapshot: string | null }): Execution =>
  job.execution ?? (job.sandbox_id || job.sandbox_snapshot ? "modal" : "local");

/** Whether the repo's base branch has its own copy; any failure to tell counts as none. */
export async function repoHasPlaybook(host: JobHost, checkout: string, base = DEFAULT_BASE) {
  try {
    await host.run("git", ["-C", checkout, "cat-file", "-e", `origin/${base}:${REPO_PLAYBOOK}`], { timeoutMs: 30_000 });
    return true;
  } catch {
    return false;
  }
}

/** The launch message's last section: which playbook to follow, and how a repo copy ranks against it. */
export function playbookSection(execution: Execution, repoCopy: boolean) {
  const path = factoryPlaybook(execution);
  return [
    "## Factory playbook",
    "",
    `The factory playbook is ${path}. Read it before anything else and follow it. It lives outside this repository and extends PStack's bundled playbooks the way a project playbook under .agents/playbooks/ does: copy the bundled steps, then apply its changes.`,
    ...(repoCopy
      ? [
          "",
          `This repository also has ${REPO_PLAYBOOK}. The factory playbook at ${path} is authoritative: where they differ, follow it. Take the repository copy only for notes specific to this repository.`,
        ]
      : []),
  ].join("\n");
}

/**
 * What the job's kind of work asks for, from playbooks/kinds. Its text goes in the launch message
 * rather than by path, so an edit reaches the next job without a new sandbox image.
 */
export function kindSection(kind: TaskKind) {
  return [
    `## Kind of work: ${KIND_LABELS[kind]}`,
    "",
    "The owner chose this kind, so triage doesn't decide it again. It adds to the factory playbook, whose standing rules still hold. When the issue plainly asks for another kind of work, do what the issue says and name that in your assumptions.",
    "",
    readFileSync(join(checkoutPlaybooks(), "kinds", `${kind}.md`), "utf8").trim(),
  ].join("\n");
}

/** Who the owner picked for each role, and playbooks/agent-team.md, which says how they work together. */
export function agentTeamSection(team: AgentTeam) {
  const agent = (role: TeamRole) => `\`${team[role].model}\` (providerInstanceId \`${team[role].provider}\`)`;
  return [
    "## Agent team",
    "",
    "The owner picked these agents for this task. This adds to the factory playbook, whose standing rules still hold.",
    "",
    ...TEAM_ROLES.map((role) => `- ${ROLE_LABELS[role]}: ${role === "writer" ? `you, asked for on ${agent(role)}` : agent(role)}`),
    "",
    teamPlaybook(),
  ].join("\n");
}

/** A launch message with its playbook section, for a thread on this host in this checkout of the repo. */
export async function withPlaybook(message: string, execution: Execution, host: JobHost, checkout: string, base?: string) {
  return `${message}\n\n${playbookSection(execution, await repoHasPlaybook(host, checkout, base))}`;
}
