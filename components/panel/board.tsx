// The highlight of moved cards and the long columns adapted from ski043/marshal-factory-v2 (MIT), see LICENSES/marshal-factory-v2.txt.
"use client";

import { LayoutGroup, motion } from "motion/react";
import { useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import type { AgentRow, MachineRow, RunRow, TaskRow } from "@/db/schema";
import { cn } from "@/lib/utils";
import { t3ThreadLink } from "@/lib/machine";
import { firstGroup, GROUP_META, groupCards, groupOf, GROUPS, movedCards, placeOf, shownCards, type Group } from "./board-columns";
import { cardHref, HIDDEN_MACHINE, isOpenCard, t3EnvironmentId, type BoardCard } from "./cards";
import { jobsHref, taskHref } from "./job-view";
import { useRowKeys } from "./row-keys";
import { StageCard } from "./run-card";
import { TaskCard } from "./task-card";

/** A local thread whose stop couldn't be confirmed opens in its machine's T3; a sandbox's has no direct link. */
function stopT3Href(card: BoardCard, machines: ReadonlyMap<string, MachineRow>) {
  if (card.stop?.view.kind !== "unconfirmed" || !card.stop.thread || card.runsOn?.kind !== "local") return undefined;
  return t3ThreadLink(card.stop.thread, t3EnvironmentId(machines.get(card.runsOn.machineId)));
}

const placesById = (cards: readonly BoardCard[]) => new Map(cards.map((c) => [c.id, placeOf(c)]));

/**
 * The cards that changed stage or column since the board last saw them, each with the number of its
 * move, until its highlight ends. A card the board hasn't shown before, on mount or after a filter, hasn't moved.
 */
function useMovedCards(cards: readonly BoardCard[]) {
  const [seen, setSeen] = useState(() => ({ cards, places: placesById(cards), moved: new Map<string, number>(), moves: 0 }));
  // Compared during render, so the card is highlighted in the same paint it appears in its new column.
  if (seen.cards !== cards) {
    const places = placesById(cards);
    const moved = new Map([...seen.moved].filter(([id]) => places.has(id)));
    let { moves } = seen;
    for (const id of movedCards(seen.places, cards)) moved.set(id, ++moves);
    setSeen({ cards, places, moved, moves });
  }
  const settle = (id: string) =>
    setSeen((current) => {
      const moved = new Map(current.moved);
      moved.delete(id);
      return { ...current, moved };
    });
  return { moved: seen.moved, settle };
}

/** The group picked on a narrow board, and what was open beside it then. */
export type PickedGroup = { group: Group; opened: string | undefined };

/**
 * One column per group, side by side; where they don't fit, one at a time behind buttons with their counts.
 */
export function Board({
  cards,
  tasks,
  taskLabels,
  agentsBySession,
  selected,
  machines,
  repoLabels,
  allDone,
  onAllDone,
  picked,
  onPick,
}: {
  cards: readonly BoardCard[];
  /** The Board's tasks no runner has claimed: written down, or started and waiting for one. */
  tasks: readonly TaskRow[];
  /** The short name of each task's repo, by task id, while more than one repo has jobs. */
  taskLabels: ReadonlyMap<string, string>;
  agentsBySession: Map<string, AgentRow[]>;
  /** What is open beside the board: a run's session id, a task's key, or neither's for the New job form. */
  selected: string | undefined;
  machines: ReadonlyMap<string, MachineRow>;
  /** Each repo's short name, while more than one repo has jobs; undefined shows no repo. */
  repoLabels?: ReadonlyMap<string, string>;
  /** Whether Finished was asked to show every card. */
  allDone: boolean;
  onAllDone: () => void;
  picked: PickedGroup | null;
  onPick: (group: Group) => void;
}) {
  const agentsOf = (runs: readonly RunRow[]) =>
    runs.flatMap((r) => agentsBySession.get(r.session_id) ?? []);
  const grouped = groupCards(cards);
  const done = shownCards(grouped.done, allDone);
  const cardsIn: Record<Group, readonly BoardCard[]> = { ...grouped, backlog: [], done: done.cards };
  const tasksIn: Record<Group, readonly TaskRow[]> = {
    backlog: tasks.filter((t) => t.status === "backlog"),
    working: tasks.filter((t) => t.status !== "backlog"),
    needs: [],
    done: [],
  };
  const counts: Record<Group, number> = {
    backlog: tasksIn.backlog.length,
    working: grouped.working.length + tasksIn.working.length,
    needs: grouped.needs.length,
    done: grouped.done.length,
  };
  const { moved, settle } = useMovedCards(cards);
  const layoutDependency = cards.map((c) => `${c.id}:${placeOf(c)}`).join();
  const boardRef = useRef<HTMLDivElement>(null);
  const openTask = tasks.find((t) => t.key === selected);
  // A task back in the backlog has the key of its failed job, whose card stays.
  const openCard = openTask ? undefined : cards.find((c) => isOpenCard(c, selected));
  const openGroup = openCard ? groupOf(openCard) : openTask && (openTask.status === "backlog" ? "backlog" : "working");
  // A job opened from another column brings its column along.
  const current = (picked?.opened === selected ? picked?.group : undefined) ?? openGroup ?? picked?.group ?? firstGroup(counts);
  const [cursor, setCursor] = useState<string | null>(() => openCard?.id ?? openTask?.id ?? null);
  useRowKeys(boardRef, {
    cursor,
    setCursor,
    columns: GROUPS.map((group) => [...cardsIn[group].map((c) => c.id), ...tasksIn[group].map((t) => t.id)]),
    hrefOf: (id) => {
      const card = cards.find((c) => c.id === id);
      if (card) return cardHref(card, "board");
      const task = tasks.find((t) => t.id === id);
      return task ? taskHref("board", task.key) : null;
    },
    closeHref: selected ? jobsHref("board") : null,
  });

  return (
    // Its own group, or each render of another layout element in the shell re-measures every card, whatever its layoutDependency.
    <LayoutGroup inherit="id">
      <div ref={boardRef} className="@container/board flex min-h-0 min-w-0 flex-1 flex-col">
        <div role="group" aria-label="Column" className="flex shrink-0 border-b @2xl/board:hidden">
          {GROUPS.map((group) => (
            <button
              key={group}
              type="button"
              aria-pressed={group === current}
              onClick={() => onPick(group)}
              className={cn(
                "-mb-px h-10 flex-auto border-b-2 px-1 text-xs whitespace-nowrap outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset sm:text-sm",
                group === current ? "border-foreground" : "border-transparent text-muted-foreground hover:text-foreground",
              )}
            >
              {GROUP_META[group].label} <Count group={group} count={counts[group]} />
            </button>
          ))}
        </div>
        <motion.div layoutScroll className="grid min-h-0 min-w-0 flex-1 grid-cols-1 overflow-hidden @2xl/board:grid-cols-4 @2xl/board:divide-x">
          {GROUPS.map((group) => (
            <section
              key={group}
              data-group={group}
              aria-label={GROUP_META[group].label}
              className={cn("flex min-h-0 min-w-0 flex-col", group !== current && "@max-2xl/board:hidden")}
            >
              <div className="flex h-9 shrink-0 items-center gap-2 border-b bg-muted/72 px-3 font-medium @max-2xl/board:hidden">
                {GROUP_META[group].label}
                <Count group={group} count={counts[group]} />
              </div>
              <motion.div layoutScroll className="flex min-h-0 flex-1 flex-col gap-1.5 overflow-x-hidden overflow-y-auto overscroll-y-contain p-2 *:shrink-0">
                {counts[group] === 0 && <p className="px-1 text-xs text-muted-foreground">{GROUP_META[group].empty}</p>}
                {cardsIn[group].map((card) => (
                  <StageCard
                    key={card.id}
                    card={card}
                    machineName={card.machineId && (machines.get(card.machineId)?.name ?? HIDDEN_MACHINE)}
                    agents={agentsOf(card.runs)}
                    selected={card === openCard}
                    cursor={cursor === card.id}
                    onFocus={() => setCursor(card.id)}
                    layoutDependency={layoutDependency}
                    move={moved.get(card.id)}
                    onHighlightEnd={() => settle(card.id)}
                    repoLabel={card.repo ? repoLabels?.get(card.repo) : undefined}
                    t3Href={stopT3Href(card, machines)}
                  />
                ))}
                {tasksIn[group].map((task) => (
                  <TaskCard
                    key={task.id}
                    task={task}
                    machines={machines}
                    repoLabel={taskLabels.get(task.id)}
                    selected={task === openTask}
                    cursor={cursor === task.id}
                    onFocus={() => setCursor(task.id)}
                  />
                ))}
                {group === "done" && done.hidden > 0 && (
                  <Button variant="ghost" size="sm" className="text-muted-foreground" onClick={onAllDone}>
                    Show all {counts.done}
                  </Button>
                )}
              </motion.div>
            </section>
          ))}
        </motion.div>
      </div>
    </LayoutGroup>
  );
}

/** How many are in a group; what waits on a person stands out. */
export const Count = ({ group, count }: { group: Group; count: number }) => (
  <span className={cn("text-xs font-normal tabular-nums", group === "needs" && count > 0 ? "text-warning" : "text-muted-foreground")}>{count}</span>
);
