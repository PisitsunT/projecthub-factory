import type { RepoSettingsRow } from "@/db/schema";
import { parseDetail } from "@/lib/onboarding";
import { missingEnv } from "@/lib/recipe";

/** What keeps a repository's jobs from running or its people from seeing them. `label` is the short form for its row, `setup` that its Setup tab is where to fix it. */
export type Problem = { label: string; title: string; fix: string; setup?: true };

type Row = Pick<RepoSettingsRow, "enabled" | "project_id" | "onboarding_state" | "onboarding_detail">;

/** What is wrong with a repository, the worst first; `places` counts where its jobs can run. A disabled one takes no jobs, so nothing is. */
export function repositoryProblems(row: Row, places: number): Problem[] {
  if (!row.enabled) return [];
  const detail = parseDetail(row.onboarding_detail);
  const state = row.onboarding_state;
  const problems: Problem[] = [];
  if (state === "failed") problems.push({ label: "Setup failed", title: "Its setup failed", fix: detail.failure?.reason ?? "The runner gave no reason.", setup: true });
  // While it is analyzed the recipe may still change.
  const missing = state && state !== "analyzing" ? missingEnv(detail.recipe, detail.secretsSet ?? []) : [];
  if (missing.length > 0) {
    problems.push({
      label: missing.length === 1 ? "Needs a secret" : "Needs secrets",
      title: `It needs ${missing.join(", ")}`,
      fix: `Its cloud image can't be built${detail.image ? " again" : ""} without ${missing.length === 1 ? "it" : "them"}.`,
      setup: true,
    });
  }
  // A repository still being set up gets its first place from that.
  if (places === 0 && state !== "analyzing" && state !== "building") {
    problems.push({
      label: "Nowhere to run",
      title: "Its jobs have nowhere to run",
      fix: "No machine you see has a checkout, and no cloud sandbox can start. Add it to a machine with factory-runner add-repo.",
    });
  }
  if (!row.project_id) problems.push({ label: "No project", title: "It is in no project", fix: "Only admins see its tasks. Put it in one on the Projects page." });
  return problems;
}
