import "./test-guard";
import assert from "node:assert/strict";
import { repositoryProblems } from "../components/panel/repository-problems";
import type { OnboardingDetail, OnboardingState } from "../lib/onboarding";

const env = (name: string, required = true) => ({ name, purpose: "", required });
const recipe = (...names: string[]) => ({ setup: ["bun install"], checks: {}, env: [...names.map((n) => env(n)), env("OPTIONAL", false)] });
const image = { id: "im-1", builtAt: "2026-01-01T00:00:00.000Z", commit: "abc", base: { versions: {}, builtAt: "" }, recipeHash: "r", warmKeyHash: "w" };
const row = (state: OnboardingState | null, detail: OnboardingDetail = {}, change = {}) => ({ enabled: true, project_id: "shop" as string | null, onboarding_state: state, onboarding_detail: detail, ...change });
const labels = (...args: Parameters<typeof repositoryProblems>) => repositoryProblems(...args).map((p) => p.label);

assert.deepEqual(labels(row("ready", { recipe: recipe("KEY"), secretsSet: ["KEY"] }), 1), [], "an optional secret is no problem");
assert.deepEqual(labels(row(null), 1), [], "nor is a repository from before onboarding");
assert.deepEqual(labels(row(null), 0), ["Nowhere to run"]);
assert.deepEqual(labels(row(null, {}, { project_id: null }), 1), ["No project"]);

const [failed] = repositoryProblems(row("failed", { failure: { reason: "The image build failed.", at: "" } }), 1);
assert.deepEqual([failed?.label, failed?.fix, failed?.setup], ["Setup failed", "The image build failed.", true]);

const needs = (detail: OnboardingDetail) => repositoryProblems(row("needs_input", detail), 1)[0];
assert.deepEqual([needs({ recipe: recipe("A") })?.label, needs({ recipe: recipe("A", "B") })?.title], ["Needs a secret", "It needs A, B"]);
assert.match(needs({ recipe: recipe("A"), image })!.fix, /built again/);
assert.deepEqual(labels(row("ready", { recipe: recipe("A"), image }), 1), ["Needs a secret"], "a build that ended after the secret was removed");

assert.deepEqual([labels(row("analyzing", { recipe: recipe("A") }), 0), labels(row("building"), 0)], [[], []], "a repository just added is on its way");
assert.deepEqual(labels(row("rebuilding"), 0), ["Nowhere to run"], "one with an image should run");
assert.deepEqual(labels(row("failed", { recipe: recipe("A") }, { project_id: null }), 0), ["Setup failed", "Needs a secret", "Nowhere to run", "No project"], "the worst comes first");
assert.deepEqual(labels(row("failed", {}, { enabled: false, project_id: null }), 0), [], "a disabled one is left alone");

console.log("repository-problems regressions passed");
