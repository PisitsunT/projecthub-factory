// Adapted from ski043/marshal-factory-v2 (MIT), see LICENSES/marshal-factory-v2.txt.
import { STAGES, type Stage } from "@/lib/events";
import type { BoardCard } from "./cards";

/** Whether the owner last chose to see the empty stages, so a reload keeps the choice. */
export const BOARD_EMPTY_COOKIE = "board_empty";

export const parseShowEmpty = (raw: unknown) => raw === "shown";

/** Merged and Failed only grow, so they show their newest cards until "Show all". */
export const TERMINAL_LIMIT = 10;
const TERMINAL: ReadonlySet<Stage> = new Set(["merged", "failed"]);

type Placed = Pick<BoardCard, "stage" | "stageAt">;

/**
 * The board's stage columns in order, and the stages with no card, which the toggle reveals.
 * Failed has a column only while it holds a card, so it is never one of the empty ones.
 */
export function boardColumns<C extends Placed>(cards: readonly C[], showEmpty: boolean) {
  const all = STAGES.map((stage) => {
    const items = cards.filter((c) => c.stage === stage);
    if (TERMINAL.has(stage)) items.sort((a, b) => b.stageAt.getTime() - a.stageAt.getTime());
    return { stage, cards: items };
  }).filter((column) => column.stage !== "failed" || column.cards.length > 0);
  return {
    columns: showEmpty ? all : all.filter((column) => column.cards.length > 0),
    empty: all.filter((column) => column.cards.length === 0).map((column) => column.stage),
  };
}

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

/** The cards in another stage than `before` has them; one it doesn't have hasn't moved. */
export function movedCards(before: ReadonlyMap<string, Stage>, cards: readonly { id: string; stage: Stage }[]) {
  return cards.filter((c) => before.has(c.id) && before.get(c.id) !== c.stage).map((c) => c.id);
}

export function shownCards<C>(column: { stage: Stage; cards: readonly C[] }, expanded: ReadonlySet<Stage>) {
  const capped = TERMINAL.has(column.stage) && !expanded.has(column.stage);
  const cards = capped ? column.cards.slice(0, TERMINAL_LIMIT) : column.cards;
  return { cards, hidden: column.cards.length - cards.length };
}
