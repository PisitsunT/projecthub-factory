import type { TaskRow } from "../db/schema";
import { labelMatches } from "./repo-name";
import type { RepoRef } from "./tasks";

// What kind of work a task is, and what it must say before a runner may start it. The kind picks
// the playbook its agent follows (playbooks/kinds). The rules read only the task, so a vague one
// stops here rather than in a run that takes a slot to ask what was meant; whether the text makes
// sense is still the agent's own triage to judge. Pure, so the forms and the actions share them.

export const TASK_KINDS = ["bug", "feature", "refactor", "chore", "docs"] as const;
export type TaskKind = (typeof TASK_KINDS)[number];

export const KIND_LABELS: Record<TaskKind, string> = { bug: "Bug", feature: "Feature", refactor: "Refactor", chore: "Chore", docs: "Docs" };
export const KIND_HINTS: Record<TaskKind, string> = {
  bug: "Something works differently than it should.",
  feature: "Something new, or a change to how something behaves.",
  refactor: "Better code that behaves the same.",
  chore: "Dependencies, CI, tooling and cleanup.",
  docs: "Text only: README, guides, comments.",
};

/** The kinds nobody can check without being told what done looks like. The others' playbooks say it: nothing else changes. */
const NEEDS_DONE_WHEN: readonly TaskKind[] = ["bug", "feature"];
export const needsDoneWhen = (kind: TaskKind | null | undefined) => kind != null && NEEDS_DONE_WHEN.includes(kind);

/** The kind a GitHub issue's labels name; undefined when none does or they name several. */
export function kindFromLabels(labels: readonly string[]): TaskKind | undefined {
  const named: Record<string, TaskKind> = {
    bug: "bug",
    regression: "bug",
    feature: "feature",
    enhancement: "feature",
    refactor: "refactor",
    refactoring: "refactor",
    chore: "chore",
    dependencies: "chore",
    ci: "chore",
    docs: "docs",
    documentation: "docs",
  };
  const kinds = new Set(labels.flatMap((label) => named[label.toLowerCase().replace(/^(?:kind|type)[:/]\s*/, "")] ?? []));
  return kinds.size === 1 ? [...kinds][0] : undefined;
}

/** A heading, as `## Done when` or `**Expected behavior**`, that says how to tell the work is done. */
const DONE_WHEN_HEADING = /^[ \t]*(?:#{1,6}[ \t]*|\*\*)(?:acceptance criteria|acceptance|done when|definition of done|expected behaviou?r|expected result|เกณฑ์|เสร็จเมื่อ|ผลที่คาดหวัง|ผลลัพธ์ที่คาดหวัง)/im;

type Described = { kind?: TaskKind | null; description: string; done_when?: string | null };

export const saysDoneWhen = (task: Pick<Described, "description" | "done_when">) => Boolean(task.done_when?.trim()) || DONE_WHEN_HEADING.test(task.description);

/** What the task still has to say before it can start, each as something to do; empty when it says enough. */
export function missingToStart(task: Described): string[] {
  const missing: string[] = [];
  if (!task.kind) missing.push("Pick what kind of work it is.");
  if (!task.description.trim()) missing.push("Describe the work.");
  if (needsDoneWhen(task.kind) && !saysDoneWhen(task)) missing.push("Say when it is done.");
  return missing;
}

/** Why the repo a task names can't be worked in: starting it anyway would send it to the default one. */
export function repoProblem(task: Pick<TaskRow, "overrides">, registry: readonly RepoRef[]): string | null {
  const asked = task.overrides.repository;
  if (asked.length === 0) return null;
  const matches = asked.length === 1 ? labelMatches(registry, asked[0]!) : [];
  return matches.length === 1 && matches[0]!.enabled ? null : `Pick another repository: ${asked.join(", ")} is not one enabled repository.`;
}
