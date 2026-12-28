import { z } from "zod";
import type { Stage } from "./events";
import type { Harness } from "./harness";
import type { EffectiveHarness } from "./settings";

// What a repository says about its own factory runs, committed at DEFINITION_PATH: instructions for
// every stage or for one, the model, and how long a stage may stay quiet. A launch reads it from the
// base branch, never from a job's branch, and a PR that edits it goes to a person
// (lib/trusted-checks.ts), so an agent can't rewrite its own instructions. What decides a merge, a
// secret or spending stays in the panel: a file that names such a key is refused as a whole, so
// nobody believes a setting that does nothing.

export const DEFINITION_PATH = ".factory/factory.yaml";

/** The stages an agent works in; the rest are not its to be told about. */
export const DEFINED_STAGES = ["triage", "investigating", "implementing", "verifying", "pr"] as const satisfies readonly Stage[];
/** `pr` is over when it is reported, so it has nothing to be quiet in. */
const QUIET_STAGES = ["triage", "investigating", "implementing", "verifying"] as const satisfies readonly Stage[];
type QuietStage = (typeof QUIET_STAGES)[number];
export type QuietMinutes = Partial<Record<Stage, number>>;

const FILE_MAX = 20_000;
const instructions = z.string().trim().min(1).max(4000);
const quietMinutes = z.number().int().min(5).max(240);
const working = z.strictObject({ instructions: instructions.optional(), quietMinutes: quietMinutes.optional() });

export const definitionSchema = z.strictObject({
  version: z.literal(1),
  /** The T3 provider instance; left out, the one the job would have run on. */
  harness: z.string().trim().min(1).max(100).optional(),
  model: z.string().trim().min(1).max(100).optional(),
  instructions: instructions.optional(),
  stages: z
    .strictObject({
      triage: working.optional(),
      investigating: working.optional(),
      implementing: working.optional(),
      verifying: working.optional(),
      pr: z.strictObject({ instructions: instructions.optional() }).optional(),
    })
    .optional(),
});
export type RepoDefinition = z.infer<typeof definitionSchema>;

export type DefinitionParse = { ok: true; definition: RepoDefinition } | { ok: false; error: string };

/** The definition in the file's text, or why it is not one. Runs on Bun, which reads the YAML. */
export function parseDefinition(text: string): DefinitionParse {
  if (text.length > FILE_MAX) return { ok: false, error: `${DEFINITION_PATH} is longer than ${FILE_MAX} characters.` };
  // Not a plain `Bun`: the panel compiles this file too, without Bun's types, and never gets here.
  const { YAML } = (globalThis as unknown as { Bun: { YAML?: { parse(text: string): unknown } } }).Bun;
  if (!YAML) return { ok: false, error: `${DEFINITION_PATH} can't be read: this runner's Bun is too old to read YAML.` };
  let yaml: unknown;
  try {
    yaml = YAML.parse(text);
  } catch {
    return { ok: false, error: `${DEFINITION_PATH} is not valid YAML.` };
  }
  const parsed = definitionSchema.safeParse(yaml);
  if (parsed.success) return { ok: true, definition: parsed.data };
  const issue = parsed.error.issues[0]!;
  return { ok: false, error: `${DEFINITION_PATH}: ${issue.path.length > 0 ? `${issue.path.join(".")}: ` : ""}${issue.message}`.slice(0, 300) };
}

/** The launch message's section with the repo's instructions; null when it gives none. */
export function definitionSection(definition: RepoDefinition): string | null {
  const stages = DEFINED_STAGES.flatMap((stage) => {
    const text = definition.stages?.[stage]?.instructions;
    return text ? [`### In stage ${stage}\n\n${text}`] : [];
  });
  if (!definition.instructions && stages.length === 0) return null;
  return [
    "## This repository's instructions",
    `They come from ${DEFINITION_PATH} on the base branch and add to the factory playbook. Where they differ from it, follow the playbook. Don't edit that file unless the issue asks for it.`,
    ...(definition.instructions ? [definition.instructions] : []),
    ...stages,
  ].join("\n\n");
}

/** How long each stage may stay quiet before the watchdog steps in; null leaves every stage to the runner's config. */
export function quietOf(definition: RepoDefinition): QuietMinutes | null {
  const set = QUIET_STAGES.flatMap((stage): [QuietStage, number][] => {
    const minutes = definition.stages?.[stage]?.quietMinutes;
    return minutes ? [[stage, minutes]] : [];
  });
  return set.length > 0 ? Object.fromEntries(set) : null;
}

/**
 * The harness a job starts on when the repo's file names one. `under` is what it would have been. A
 * person's own choice wins, and one that no runner reports enabled is a problem and `under` applies.
 */
export function definedHarness(definition: RepoDefinition, under: EffectiveHarness, harnesses: readonly Harness[] | null): { harness: EffectiveHarness; problem?: string } {
  if (under.from === "person" || (!definition.harness && !definition.model)) return { harness: under };
  const provider = definition.harness ?? under.provider;
  const models = harnesses?.find((h) => h.id === provider && h.enabled)?.models ?? [];
  const model = definition.model ? models.find((m) => m.slug === definition.model) : models[0];
  if (model) return { harness: { provider, model: model.slug, from: "repo" } };
  return {
    harness: under,
    problem: `${DEFINITION_PATH} asks for ${definition.model ? `model ${definition.model} on ` : ""}harness ${provider}, which no runner reports enabled, so it runs on ${under.model} on ${under.provider}.`,
  };
}
