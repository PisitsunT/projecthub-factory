// Moving between columns by key, the moved cards and the long columns adapted from ski043/marshal-factory-v2 (MIT), see LICENSES/marshal-factory-v2.txt.
import { STAGES } from "@/lib/events";
import type { BoardCard } from "./cards";

/** What the board and the list sort jobs into: who has to do something next. */
export const GROUPS = ["backlog", "working", "needs", "done"] as const;
export type Group = (typeof GROUPS)[number];

export const GROUP_META: Record<Group, { label: string; empty: string }> = {
  backlog: { label: "Backlog", empty: "Nothing in the backlog." },
  working: { label: "Working", empty: "No job is running." },
  needs: { label: "Needs you", empty: "Nothing waits on you." },
  done: { label: "Finished", empty: "Nothing finished yet." },
};

/** Finished only grows, so the board shows its newest cards until "Show all". */
export const DONE_LIMIT = 10;

type Stands = Pick<BoardCard, "stage" | "needs" | "jobId"> & { latest: { status: string } | null };
type Placed = Stands & Pick<BoardCard, "stageAt">;

/**
 * The group a job is in. What the inbox lists is in Needs you, whatever its stage. A run the factory
 * never claimed is finished once it ends: nothing moves it on from the stage it last reported.
 */
export function groupOf(card: Stands): Exclude<Group, "backlog"> {
  if (card.needs) return "needs";
  if (card.stage === "merged" || card.stage === "failed") return "done";
  return card.jobId === null && card.latest?.status === "ended" ? "done" : "working";
}

/**
 * The jobs of each group: in Working the furthest along first, in Needs you in the inbox's order,
 * in Finished the newest first. Otherwise the incoming order stays.
 */
export function groupCards<C extends Placed>(cards: readonly C[]): Record<Exclude<Group, "backlog">, C[]> {
  const of = (group: Group) => cards.filter((c) => groupOf(c) === group);
  return {
    working: of("working").sort((a, b) => STAGES.indexOf(b.stage) - STAGES.indexOf(a.stage)),
    needs: of("needs").sort((a, b) => a.needs!.rank - b.needs!.rank),
    done: of("done").sort((a, b) => b.stageAt.getTime() - a.stageAt.getTime()),
  };
}

/** The group a narrow board shows until someone picks another: what waits on them, else the first with something in it. */
export const firstGroup = (counts: Record<Group, number>): Group =>
  (["needs", "working", "backlog", "done"] as const).find((group) => counts[group] > 0) ?? "backlog";

/** The first card of the first column that has one. */
const firstCard = (columns: readonly (readonly string[])[]) => columns.find((ids) => ids.length > 0)?.[0] ?? null;

/**
 * The card one column over: the nearest column that way that has one, at the same row or its last.
 * Null at the edge. With no active card on the board, the first card.
 */
export function cardBeside(columns: readonly (readonly string[])[], active: string | null, by: 1 | -1): string | null {
  const from = columns.findIndex((ids) => active !== null && ids.includes(active));
  if (from === -1) return firstCard(columns);
  const row = columns[from]!.indexOf(active!);
  for (let at = from + by; at >= 0 && at < columns.length; at += by) {
    const ids = columns[at]!;
    if (ids.length > 0) return ids[Math.min(row, ids.length - 1)]!;
  }
  return null;
}

/** The column holding the active card, else the first that has one. */
export function columnOf(columns: readonly (readonly string[])[], active: string | null): readonly string[] {
  return columns.find((ids) => active !== null && ids.includes(active)) ?? columns.find((ids) => ids.length > 0) ?? [];
}

/** Where a card stands: its group, and its stage there. */
export const placeOf = (card: Stands) => `${groupOf(card)}:${card.stage}`;

/** The cards in another place than `before` has them; one it doesn't have hasn't moved. */
export function movedCards(before: ReadonlyMap<string, string>, cards: readonly (Stands & { id: string })[]) {
  return cards.filter((c) => before.has(c.id) && before.get(c.id) !== placeOf(c)).map((c) => c.id);
}

export function shownCards<C>(cards: readonly C[], all: boolean) {
  const shown = all ? cards : cards.slice(0, DONE_LIMIT);
  return { cards: shown, hidden: cards.length - shown.length };
}
