import { z } from "zod";

// The agent's confidence, one rating per dimension, so the owner sees where to look first. Advice
// only: the merge decision (lib/merge-decision.ts) never reads it, and the check run that carries it
// on GitHub is always neutral. Optional, since agents started before it existed don't send it.

export const DIMENSIONS = ["risk", "correctness", "security", "performance", "reversibility"] as const;
export type Dimension = (typeof DIMENSIONS)[number];
export const RATINGS = ["good", "check", "concern"] as const;
export type Rating = (typeof RATINGS)[number];

export const DIMENSION_LABELS: Record<Dimension, string> = { risk: "Risk", correctness: "Correctness", security: "Security", performance: "Performance", reversibility: "Easy to undo" };
export const RATING_LABELS: Record<Rating, string> = { good: "Good", check: "Worth a look", concern: "Concern" };

const ASKED: Record<Dimension, string> = {
  risk: "How much could break elsewhere if this is wrong.",
  correctness: "Whether it does what the issue asked, edge cases included.",
  security: "Access, secrets, input handling and dependencies.",
  performance: "Speed, memory, queries and cost at real sizes.",
  reversibility: "Whether a revert alone undoes it; a migration or a published format may not.",
};

const ratedSchema = z
  .object({
    rating: z.enum(RATINGS).describe("good: nothing to look at. check: worth the owner's look. concern: you expect a problem."),
    note: z.string().min(1).max(300).optional().describe("Required unless good: what to look at, in one sentence."),
  })
  .refine((d) => d.rating === "good" || d.note, { message: "say what to look at in note", path: ["note"] });

export const dimensionsSchema = z.object(Object.fromEntries(DIMENSIONS.map((d) => [d, ratedSchema.describe(ASKED[d])])) as Record<Dimension, typeof ratedSchema>);
export type Dimensions = z.infer<typeof dimensionsSchema>;

/** The dimensions rated below good, concerns first. */
export function flagged(dimensions: Dimensions): { dimension: Dimension; rating: Rating; note: string }[] {
  const rated = DIMENSIONS.map((dimension) => ({ dimension, rating: dimensions[dimension].rating, note: dimensions[dimension].note ?? "" }));
  return [...rated.filter((d) => d.rating === "concern"), ...rated.filter((d) => d.rating === "check")];
}

export function dimensionsSummary(dimensions: Dimensions): string {
  const open = flagged(dimensions);
  return open.length === 0 ? "Good on every dimension" : open.map((d) => `${DIMENSION_LABELS[d.dimension]}: ${RATING_LABELS[d.rating].toLowerCase()}`).join(", ");
}

const cell = (text: string) => text.replace(/\s+/g, " ").replaceAll("|", "\\|").trim();

export const dimensionsTable = (dimensions: Dimensions) =>
  ["| | | |", "| --- | --- | --- |", ...DIMENSIONS.map((d) => `| ${DIMENSION_LABELS[d]} | ${RATING_LABELS[dimensions[d].rating]} | ${cell(dimensions[d].note ?? "")} |`)].join("\n");

/** The check run on the PR's head. Its external id tells it from a repo's own check of the same name. */
export const CONFIDENCE_CHECK = { name: "Merge confidence", externalId: "projecthub-factory:merge-confidence" } as const;

export function confidenceCheck(dimensions: Dimensions, confident: boolean): { title: string; summary: string } {
  return {
    title: `${confident ? "Confident" : "Not confident"} · ${dimensionsSummary(dimensions)}`.slice(0, 250),
    summary: `${dimensionsTable(dimensions)}\n\nThe agent's own view from its last report. It is advice: it neither blocks nor approves a merge.`,
  };
}
