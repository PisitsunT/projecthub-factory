import { useRouter } from "next/navigation";
import { type RefObject, useEffect, useRef } from "react";
import { cardBeside, columnOf } from "./board-columns";
import { isTyping } from "./panel-shell";

type RowKeys = {
  /** The row J and K stand on, by its data-row id. */
  cursor: string | null;
  setCursor: (id: string | null) => void;
  /** Where Enter on the cursor's row goes; null when the row opens nothing. */
  hrefOf: (id: string) => string | null;
  /** Where Esc goes while something is open; null when nothing is. */
  closeHref: string | null;
  /** False while the list is hidden, so its keys don't act on rows nobody sees. */
  enabled?: boolean;
  /** A board's row ids, column by column; absent for a list. */
  columns?: readonly (readonly string[])[];
};

/** By slot, not role: a toast is a role="dialog" too, and mustn't stop the keys. */
const OPEN_DIALOG = '[data-slot$="dialog-popup"][data-open], [data-slot="sheet-popup"][data-open]';

/**
 * J and K (or the arrows) walk the list's [data-row] elements, Enter opens the cursor's row and
 * Esc closes what is open. On a board J and K stay in the cursor's column, and H and L (or the side
 * arrows) go to the nearest column that has a card. Keys typed in a field, or pressed in a dialog,
 * a menu or a detail pane, belong to them.
 */
export function useRowKeys(listRef: RefObject<HTMLElement | null>, keys: RowKeys) {
  const router = useRouter();
  // The handler reads these on each key press, so it never needs to re-subscribe.
  const latest = useRef(keys);
  useEffect(() => {
    latest.current = keys;
  });

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (latest.current.enabled === false || e.metaKey || e.ctrlKey || e.altKey || isTyping(e.target)) return;
      if (e.target !== document.body && !(e.target instanceof Node && listRef.current?.contains(e.target))) return;
      const { cursor, setCursor, hrefOf, closeHref, columns: allColumns } = latest.current;
      // Focus can fall back to the body while a dialog is open.
      if (allColumns && document.querySelector(OPEN_DIALOG)) return;
      // A narrow board shows one column and hides the rest.
      const allRows = () => Array.from(listRef.current?.querySelectorAll<HTMLElement>("[data-row]") ?? []).filter((row) => row.getClientRects().length > 0);
      const seen = allColumns && new Set(allRows().map((row) => row.dataset.row!));
      const columns = seen && allColumns.map((ids) => ids.filter((id) => seen.has(id)));
      switch (e.key) {
        case "j":
        case "k":
        case "ArrowDown":
        case "ArrowUp": {
          const column = columns && new Set(columnOf(columns, cursor));
          const rows = column ? allRows().filter((row) => column.has(row.dataset.row!)) : allRows();
          const at = rows.findIndex((row) => row.dataset.row === cursor);
          const down = e.key === "j" || e.key === "ArrowDown";
          const next = rows[at === -1 ? 0 : down ? Math.min(rows.length - 1, at + 1) : Math.max(0, at - 1)];
          next?.focus();
          setCursor(next?.dataset.row ?? null);
          e.preventDefault();
          return;
        }
        case "h":
        case "l":
        case "ArrowLeft":
        case "ArrowRight": {
          if (!columns) return;
          const id = cardBeside(columns, cursor, e.key === "l" || e.key === "ArrowRight" ? 1 : -1);
          if (id === null) return;
          allRows().find((row) => row.dataset.row === id)?.focus();
          setCursor(id);
          e.preventDefault();
          return;
        }
        case "Enter": {
          // A focused row is a link and opens itself.
          if (e.target !== document.body) return;
          const href = cursor && (!seen || seen.has(cursor)) && hrefOf(cursor);
          if (href) router.push(href, { scroll: false });
          return;
        }
        case "Escape":
          if (closeHref) router.push(closeHref, { scroll: false });
          return;
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [router, listRef]);
}
