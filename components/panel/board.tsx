// Empty and terminal stage handling adapted from ski043/marshal-factory-v2 (MIT), see LICENSES/marshal-factory-v2.txt.
"use client";

import { LayoutGroup, motion } from "motion/react";
import { useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import type { AgentRow, MachineRow, RunRow, TaskRow } from "@/db/schema";
import { cn } from "@/lib/utils";
import type { Stage } from "@/lib/events";
import { t3ThreadLink } from "@/lib/machine";
import { taskPath } from "@/lib/tasks";
import { boardColumns, movedCards, shownCards } from "./board-columns";
import { cardHref, HIDDEN_MACHINE, t3EnvironmentId, type BoardCard } from "./cards";
import { jobsHref } from "./job-view";
import { useRowKeys } from "./row-keys";
import { StageCard } from "./run-card";
import { STAGE_META } from "./stages";
import { TaskCard } from "./task-card";

/** A local thread whose stop couldn't be confirmed opens in its machine's T3; a sandbox's has no direct link. */
function stopT3Href(card: BoardCard, machines: ReadonlyMap<string, MachineRow>) {
  if (card.stop?.view.kind !== "unconfirmed" || !card.stop.thread || card.runsOn?.kind !== "local") return undefined;
  return t3ThreadLink(card.stop.thread, t3EnvironmentId(machines.get(card.runsOn.machineId)));
}

const stagesById = (cards: readonly BoardCard[]) => new Map(cards.map((c) => [c.id, c.stage]));

/**
 * The cards that changed stage since the board last saw them, each with the number of its move, until
 * its highlight ends. A card the board hasn't shown before, on mount or after a filter, hasn't moved.
 */
function useMovedCards(cards: readonly BoardCard[]) {
  const [seen, setSeen] = useState(() => ({ cards, stages: stagesById(cards), moved: new Map<string, number>(), moves: 0 }));
  // Compared during render, so the card is highlighted in the same paint it appears in its new column.
  if (seen.cards !== cards) {
    const stages = stagesById(cards);
    const moved = new Map([...seen.moved].filter(([id]) => stages.has(id)));
    let { moves } = seen;
    for (const id of movedCards(seen.stages, cards)) moved.set(id, ++moves);
    setSeen({ cards, stages, moved, moves });
  }
  const settle = (id: string) =>
    setSeen((current) => {
      const moved = new Map(current.moved);
      moved.delete(id);
      return { ...current, moved };
    });
  return { moved: seen.moved, settle };
}

export function Board({
  cards,
  tasks,
  assignees,
  agentsBySession,
  selected,
  machines,
  repoLabels,
  showEmpty,
  onToggleEmpty,
  expanded,
  onExpand,
}: {
  cards: readonly BoardCard[];
  /** The Board's tasks no runner is working on, for the first column. */
  tasks: readonly TaskRow[];
  /** Who each task's job is assigned to, by job key. */
  assignees: ReadonlyMap<string, string>;
  agentsBySession: Map<string, AgentRow[]>;
  selected: string | undefined;
  machines: ReadonlyMap<string, MachineRow>;
  /** Each repo's short name, while more than one repo has jobs; undefined shows no repo. */
  repoLabels?: ReadonlyMap<string, string>;
  /** Whether stages with no card get a column too. */
  showEmpty: boolean;
  onToggleEmpty: () => void;
  /** The Merged and Failed columns asked to show every card. */
  expanded: ReadonlySet<Stage>;
  onExpand: (stage: Stage) => void;
}) {
  const agentsOf = (runs: readonly RunRow[]) =>
    runs.flatMap((r) => agentsBySession.get(r.session_id) ?? []);
  const { columns, empty } = boardColumns(cards, showEmpty);
  const { moved, settle } = useMovedCards(cards);
  const layoutDependency = cards.map((c) => `${c.id}:${c.stage}`).join();
  const boardRef = useRef<HTMLDivElement>(null);
  const isOpen = (card: BoardCard) => card.runs.some((r) => r.session_id === selected);
  const [cursor, setCursor] = useState<string | null>(() => cards.find(isOpen)?.id ?? null);
  useRowKeys(boardRef, {
    cursor,
    setCursor,
    columns: [tasks.map((t) => t.id), ...columns.map((column) => shownCards(column, expanded).cards.map((c) => c.id))],
    hrefOf: (id) => {
      const card = cards.find((c) => c.id === id);
      if (card) return cardHref(card, "board");
      const task = tasks.find((t) => t.id === id);
      return task ? taskPath(task.key) : null;
    },
    closeHref: selected ? jobsHref("board") : null,
  });

  return (
    // Its own group, or each render of another layout element in the shell re-measures every card, whatever its layoutDependency.
    <LayoutGroup inherit="id">
      <motion.div ref={boardRef} layoutScroll className="flex min-h-0 min-w-0 flex-1 divide-x overflow-x-auto overflow-y-hidden">
        <section aria-label="Backlog" className="flex h-full min-w-72 flex-1 basis-0 flex-col">
          <div className="flex h-9 shrink-0 items-center gap-2 border-b bg-muted/72 px-3 font-medium">
            <span className="size-2 rounded-full bg-faint" />
            Backlog
            <span className="text-xs text-muted-foreground tabular-nums">{tasks.length}</span>
          </div>
          <div className="flex min-h-0 flex-1 flex-col gap-1.5 overflow-y-auto overscroll-y-contain p-2">
            {tasks.length === 0 && <p className="px-1 text-xs text-faint">None</p>}
            {tasks.map((task) => (
              <TaskCard key={task.id} task={task} machines={machines} cursor={cursor === task.id} onFocus={() => setCursor(task.id)} />
            ))}
          </div>
        </section>
        {columns.map((column) => {
          const { stage, cards: items } = column;
          const shown = shownCards(column, expanded);
          return (
            <section
              key={stage}
              data-stage={stage}
              aria-label={STAGE_META[stage].label}
              className="flex h-full min-w-72 flex-1 basis-0 flex-col"
            >
              <div className="flex h-9 shrink-0 items-center gap-2 border-b bg-muted/72 px-3 font-medium">
                <span className={cn("size-2 rounded-full", STAGE_META[stage].dot)} />
                {STAGE_META[stage].label}
                <span className="text-xs text-muted-foreground tabular-nums">{items.length}</span>
              </div>
              <motion.div layoutScroll className="flex min-h-0 flex-1 flex-col gap-1.5 overflow-x-hidden overflow-y-auto overscroll-y-contain p-2">
                {items.length === 0 && <p className="px-1 text-xs text-faint">None</p>}
                {shown.cards.map((card) => (
                  <StageCard
                    key={card.id}
                    card={card}
                    machineName={card.machineId && (machines.get(card.machineId)?.name ?? HIDDEN_MACHINE)}
                    agents={agentsOf(card.runs)}
                    selected={isOpen(card)}
                    cursor={cursor === card.id}
                    onFocus={() => setCursor(card.id)}
                    layoutDependency={layoutDependency}
                    move={moved.get(card.id)}
                    onHighlightEnd={() => settle(card.id)}
                    repoLabel={card.repo ? repoLabels?.get(card.repo) : undefined}
                    assignee={card.jobKey ? assignees.get(card.jobKey) : undefined}
                    t3Href={stopT3Href(card, machines)}
                  />
                ))}
                {shown.hidden > 0 && (
                  <Button variant="ghost" size="sm" className="shrink-0 text-muted-foreground" onClick={() => onExpand(stage)}>
                    Show all {items.length}
                  </Button>
                )}
              </motion.div>
            </section>
          );
        })}
        {empty.length > 0 && (
          <div className="flex h-full shrink-0 flex-col">
            <div className="flex h-9 shrink-0 items-center border-b bg-muted/72 px-1">
              <Button
                variant="ghost"
                size="sm"
                className="text-muted-foreground"
                aria-expanded={showEmpty}
                title={empty.map((stage) => STAGE_META[stage].label).join(", ")}
                onClick={onToggleEmpty}
              >
                {showEmpty ? "Hide empty stages" : `${empty.length} empty ${empty.length === 1 ? "stage" : "stages"}`}
              </Button>
            </div>
          </div>
        )}
      </motion.div>
    </LayoutGroup>
  );
}
