// Empty and terminal stage handling adapted from ski043/marshal-factory-v2 (MIT), see LICENSES/marshal-factory-v2.txt.
import { Button } from "@/components/ui/button";
import type { AgentRow, MachineRow, RunRow, TaskRow } from "@/db/schema";
import { cn } from "@/lib/utils";
import type { Stage } from "@/lib/events";
import { t3ThreadLink } from "@/lib/machine";
import { boardColumns, shownCards } from "./board-columns";
import { HIDDEN_MACHINE, t3EnvironmentId, type BoardCard } from "./cards";
import { StageCard } from "./run-card";
import { STAGE_META } from "./stages";
import { TaskCard } from "./task-card";

/** A local thread whose stop couldn't be confirmed opens in its machine's T3; a sandbox's has no direct link. */
function stopT3Href(card: BoardCard, machines: ReadonlyMap<string, MachineRow>) {
  if (card.stop?.view.kind !== "unconfirmed" || !card.stop.thread || card.runsOn?.kind !== "local") return undefined;
  return t3ThreadLink(card.stop.thread, t3EnvironmentId(machines.get(card.runsOn.machineId)));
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

  return (
    <div className="flex min-h-0 min-w-0 flex-1 divide-x overflow-x-auto overflow-y-hidden">
      <section aria-label="Backlog" className="flex h-full min-w-64 flex-1 basis-0 flex-col">
        <div className="flex h-9 shrink-0 items-center gap-2 border-b bg-muted/72 px-3 font-medium">
          <span className="size-2 rounded-full bg-faint" />
          Backlog
          <span className="text-xs text-muted-foreground tabular-nums">{tasks.length}</span>
        </div>
        <div className="flex min-h-0 flex-1 flex-col gap-1.5 overflow-y-auto overscroll-y-contain p-2">
          {tasks.length === 0 && <p className="px-1 text-xs text-faint">None</p>}
          {tasks.map((task) => (
            <TaskCard key={task.id} task={task} machines={machines} />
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
            className="flex h-full min-w-64 flex-1 basis-0 flex-col"
          >
            <div className="flex h-9 shrink-0 items-center gap-2 border-b bg-muted/72 px-3 font-medium">
              <span className={cn("size-2 rounded-full", STAGE_META[stage].dot)} />
              {STAGE_META[stage].label}
              <span className="text-xs text-muted-foreground tabular-nums">{items.length}</span>
            </div>
            <div className="flex min-h-0 flex-1 flex-col gap-1.5 overflow-y-auto overscroll-y-contain p-2">
              {items.length === 0 && <p className="px-1 text-xs text-faint">None</p>}
              {shown.cards.map((card) => (
                <StageCard
                  key={card.id}
                  card={card}
                  machineName={card.machineId && (machines.get(card.machineId)?.name ?? HIDDEN_MACHINE)}
                  agents={agentsOf(card.runs)}
                  selected={card.runs.some((r) => r.session_id === selected)}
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
            </div>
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
    </div>
  );
}
