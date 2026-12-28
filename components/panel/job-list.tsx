"use client";

import { ArchiveIcon, ArchiveRestoreIcon, ChevronRightIcon } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import Link from "next/link";
import type React from "react";
import { useRef, useState, useTransition } from "react";
import { archiveJobs, unarchiveJobs } from "@/app/actions/archive";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty";
import { Spinner } from "@/components/ui/spinner";
import { toastManager } from "@/components/ui/toast";
import type { AgentRow, MachineRow, TaskRow } from "@/db/schema";
import { isFinished } from "@/lib/archive";
import { allowsIn } from "@/lib/auth/roles";
import { stopLine } from "@/lib/stop";
import { KIND_LABELS } from "@/lib/task-kinds";
import { cn } from "@/lib/utils";
import { useAccess } from "./access";
import { Count } from "./board";
import { GROUP_META, groupCards, groupOf, GROUPS, type Group } from "./board-columns";
import { cardStatus, outcomeStatus, type CardStatus } from "./card-status";
import { cardHref, harnessLine, HIDDEN_MACHINE, isOpenCard, showsDecision, whereLine, type BoardCard } from "./cards";
import { EvidenceLine } from "./evidence";
import { formatUsd, spendOf } from "./format";
import { jobsHref, taskHref } from "./job-view";
import { decisionLine } from "./merge-decision";
import { useRowKeys } from "./row-keys";
import { STAGE_META } from "./stages";
import { Assignee, pinnedTo, StartButton, waitingFor } from "./task-card";
import { ShortTime } from "./time";

const spring = { type: "spring", stiffness: 500, damping: 40 } as const;

const TONE: Record<CardStatus["tone"], string> = {
  warning: "text-warning",
  error: "text-destructive",
  success: "text-success",
  info: "text-info",
  outline: "text-muted-foreground",
};

/** A finished, claimed job whose stop, if any, is confirmed; archiveRefusal has the server's rule. */
const pickable = (card: BoardCard) => card.jobId !== null && isFinished(card.stage) && (!card.stop || card.stop.view.kind === "confirmed");

const ROW = "flex h-9 min-w-0 flex-1 items-center gap-3 ps-1 pe-4 text-left outline-none @3xl:pe-5";
const CELL = "hidden shrink-0 truncate text-xs text-muted-foreground";

/** The cells every row starts with, a task's and a job's. */
function Lead({ id, title, busy, status, tone, hint, repo, person }: { id: string; title: string; busy: boolean; status: string; tone: string; hint?: string; repo: string | undefined; person: string | null }) {
  return (
    <>
      <span className="hidden w-20 shrink-0 truncate font-mono text-xs text-muted-foreground @lg:block">{id}</span>
      <span className="flex min-w-0 flex-1 items-center gap-2">
        <span className="truncate">{title}</span>
        {busy && <Spinner className="size-3 shrink-0 text-muted-foreground" />}
      </span>
      <span className={cn("w-24 shrink-0 truncate text-xs @lg:w-28", tone)} title={hint}>
        {status}
      </span>
      <span className={cn(CELL, "w-24 @2xl:block")}>{repo}</span>
      <span className={cn(CELL, "w-20 @2xl:block")}>{person && <Assignee email={person} />}</span>
    </>
  );
}

function JobCells({ card, machineName, repo, agentsBySession }: { card: BoardCard; machineName: string | null; repo: string | undefined; agentsBySession: Map<string, AgentRow[]> }) {
  const group = groupOf(card);
  const said = group === "working" ? cardStatus(card) : outcomeStatus(card);
  const status = said && said.label !== "Working" ? said : { label: STAGE_META[card.stage].label, tone: "outline" as const };
  const why = card.needs?.why ?? (card.stop ? stopLine(card.stop.view) : showsDecision(card) ? decisionLine(card.mergeDecision).text : undefined);
  const where = card.runsOn && (card.runsOn.kind !== "local" ? [whereLine(card.runsOn, null), card.runsOn.sandbox].filter(Boolean).join(" · ") : (machineName ?? HIDDEN_MACHINE));
  return (
    <>
      <Lead
        id={card.jobKey ?? card.id.slice(0, 8)}
        title={card.title}
        busy={card.latest?.status === "active"}
        status={status.label}
        tone={TONE[status.tone]}
        hint={why}
        repo={repo}
        person={card.person}
      />
      <span className={cn(CELL, "w-32 @4xl:block")} title={card.runsOn ? whereLine(card.runsOn, machineName) : undefined}>
        {where}
      </span>
      <span className={cn(CELL, "w-40 @6xl:block")}>{card.evidence && <EvidenceLine line={card.evidence} />}</span>
      <span className={cn(CELL, "w-28 @7xl:block")}>{card.harness && harnessLine(card.harness)}</span>
      <span className={cn(CELL, "w-14 text-right font-mono tabular-nums @3xl:block")}>{formatUsd(spendOf(card.attemptRuns, agentsBySession))}</span>
      <span className={cn(CELL, "w-12 text-right tabular-nums @lg:block")}>
        <ShortTime date={card.updatedAt} />
      </span>
    </>
  );
}

function TaskCells({ task, machine, repo }: { task: TaskRow; machine: string | null; repo: string | undefined }) {
  const waiting = task.status !== "backlog";
  return (
    <>
      <Lead
        id={task.key}
        title={task.title}
        busy={waiting}
        status={waiting ? "Waiting" : task.kind ? KIND_LABELS[task.kind] : ""}
        tone="text-muted-foreground"
        hint={waiting ? waitingFor(machine) : undefined}
        repo={repo}
        person={task.assignee}
      />
      <span className={cn(CELL, "w-32 @4xl:block")}>{machine}</span>
      <span className={cn(CELL, "w-40 @6xl:block")} />
      <span className={cn(CELL, "w-28 @7xl:block")} />
    </>
  );
}

/** The leading cell every row and group header has, so the columns line up whether or not it holds a checkbox. */
function PickCell({ children }: { children?: React.ReactNode }) {
  return <span className="flex h-9 w-9 shrink-0 items-center ps-4 @3xl:w-10 @3xl:ps-5">{children}</span>;
}

/** One row of the list; it comes and goes with a slide, and is marked while the keys stand on it. */
function Line({ cursor, open, children }: { cursor: boolean; open: boolean | "picked"; children: React.ReactNode }) {
  return (
    <motion.li
      initial={{ height: 0, opacity: 0 }}
      animate={{ height: "auto", opacity: 1 }}
      exit={{ height: 0, opacity: 0 }}
      transition={{ duration: 0.2, ease: [0.23, 1, 0.32, 1] }}
      className={cn(
        "relative flex items-center border-b transition-colors duration-150 hover:bg-accent/60 has-focus-visible:bg-accent",
        open === true ? "bg-accent" : (cursor || open === "picked") && "bg-accent/60",
      )}
    >
      {cursor && <span aria-hidden className="absolute inset-y-0 left-0 w-0.5 bg-foreground" />}
      {children}
    </motion.li>
  );
}

/**
 * Every job as one dense row, in the board's groups. J and K walk the rows, Enter opens one, Esc closes it.
 * Finished jobs have a checkbox, and the picked ones are archived together; the archive lists them the same way to restore.
 */
export function JobList({
  cards,
  agentsBySession,
  selected,
  machines,
  repoLabels,
  archived = false,
  tasks = [],
  taskLabels,
}: {
  cards: readonly BoardCard[];
  /** The Board's tasks no runner has claimed. */
  tasks?: readonly TaskRow[];
  /** The short name of each task's repo, by task id, while more than one repo has jobs. */
  taskLabels?: ReadonlyMap<string, string>;
  agentsBySession: Map<string, AgentRow[]>;
  /** What is open beside the list: a run's session id, a task's key, or neither's for the New job form. */
  selected: string | undefined;
  machines: ReadonlyMap<string, MachineRow>;
  /** Each repo's short name, while more than one repo has jobs; undefined shows no repo. */
  repoLabels?: ReadonlyMap<string, string>;
  /** The archive: its rows are restored instead of archived, and none of them waits on anyone. */
  archived?: boolean;
}) {
  const listRef = useRef<HTMLDivElement>(null);
  const [closed, setClosed] = useState<readonly Group[]>([]);
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const [pending, startTransition] = useTransition();
  const openTask = tasks.find((t) => t.key === selected);
  // A task back in the backlog has the key of its failed job, whose row stays.
  const isOpen = (card: BoardCard) => !openTask && isOpenCard(card, selected);
  const [cursor, setCursor] = useState<string | null>(() => cards.find(isOpen)?.id ?? openTask?.id ?? null);
  useRowKeys(listRef, {
    cursor,
    setCursor,
    hrefOf: (id) => {
      const card = cards.find((c) => c.id === id);
      if (card) return cardHref(card, "list", archived);
      const task = tasks.find((t) => t.id === id);
      return task ? taskHref("list", task.key) : null;
    },
    closeHref: selected ? jobsHref("list", undefined, archived) : null,
  });
  // A job archived elsewhere, or moved on, drops out of the selection with its row.
  const access = useAccess();
  const mayPick = (c: BoardCard) => pickable(c) && allowsIn(access, "work", c.project);
  const chosen = cards.filter((c) => picked.has(c.id) && mayPick(c));
  const pick = (ids: readonly string[], on: boolean) =>
    setPicked((current) => {
      const next = new Set(current);
      for (const id of ids) {
        if (on) next.add(id);
        else next.delete(id);
      }
      return next;
    });
  const act = () => {
    const ids = chosen.map((c) => c.jobId!);
    startTransition(async () => {
      const outcome = await (archived ? unarchiveJobs(ids) : archiveJobs(ids)).catch((e: unknown) => ({ ok: false, message: e instanceof Error ? e.message : String(e) }));
      if (!outcome.ok) {
        toastManager.add({ type: "error", title: outcome.message });
        return;
      }
      toastManager.add({ type: "success", title: outcome.message });
      setPicked(new Set());
    });
  };

  if (cards.length === 0 && tasks.length === 0) {
    return (
      <div className="min-h-0 flex-1 overflow-y-auto p-5">
        <Empty className="border">
          <EmptyHeader>
            {archived ? (
              <>
                <EmptyTitle>No archived jobs</EmptyTitle>
                <EmptyDescription>Merged and failed jobs you archive from the list wait here until you restore them.</EmptyDescription>
              </>
            ) : (
              <>
                <EmptyTitle>No jobs yet</EmptyTitle>
                <EmptyDescription>Add one with New job, or start a run that reports its stages.</EmptyDescription>
              </>
            )}
          </EmptyHeader>
        </Empty>
      </div>
    );
  }

  const newestFirst = (rows: readonly BoardCard[]) => [...rows].sort((a, b) => b.stageAt.getTime() - a.stageAt.getTime());
  const cardsIn: Record<Group, readonly BoardCard[]> = archived ? { backlog: [], working: [], needs: [], done: newestFirst(cards) } : { backlog: [], ...groupCards(cards) };
  const tasksIn = (group: Group) => (group === "backlog" ? tasks.filter((t) => t.status === "backlog") : group === "working" ? tasks.filter((t) => t.status !== "backlog") : []);

  return (
    <div ref={listRef} className="@container flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto">
      <div className="flex-1">
        {GROUPS.map((group) => {
          const rows = cardsIn[group];
          const waiting = tasksIn(group);
          if (rows.length + waiting.length === 0) return null;
          const open = !closed.includes(group);
          const { label } = GROUP_META[group];
          const pickableIds = rows.filter(mayPick).map((c) => c.id);
          const pickedHere = pickableIds.filter((id) => picked.has(id)).length;
          return (
            <section key={group} data-group={group} aria-label={label}>
              <div className="sticky top-0 z-10 flex h-9 items-center border-b bg-muted/72 backdrop-blur-sm">
                <PickCell>
                  {pickableIds.length > 0 && (
                    <Checkbox
                      aria-label={group === "done" ? "Select all finished jobs" : "Select the failed jobs that need you"}
                      checked={pickedHere === pickableIds.length}
                      indeterminate={pickedHere > 0 && pickedHere < pickableIds.length}
                      onCheckedChange={(on) => pick(pickableIds, on)}
                    />
                  )}
                </PickCell>
                <button
                  type="button"
                  aria-expanded={open}
                  onClick={() => setClosed((c) => (open ? [...c, group] : c.filter((g) => g !== group)))}
                  className="flex h-full min-w-0 flex-1 items-center gap-2 ps-1 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                >
                  <ChevronRightIcon className={cn("size-3.5 text-muted-foreground transition-transform duration-200 ease-out", open && "rotate-90")} />
                  <span className="font-medium">{label}</span>
                  <Count group={group} count={rows.length + waiting.length} />
                </button>
              </div>
              <AnimatePresence initial={false}>
                {open && (
                  <motion.ul initial={{ height: 0 }} animate={{ height: "auto" }} exit={{ height: 0 }} transition={spring} className="overflow-hidden">
                    <AnimatePresence initial={false}>
                      {rows.map((card) => {
                        const href = cardHref(card, "list", archived);
                        const cells = (
                          <JobCells
                            card={card}
                            machineName={card.machineId && (machines.get(card.machineId)?.name ?? HIDDEN_MACHINE)}
                            repo={card.repo ? repoLabels?.get(card.repo) : undefined}
                            agentsBySession={agentsBySession}
                          />
                        );
                        const row = { "data-row": card.id, onFocus: () => setCursor(card.id) };
                        return (
                          <Line key={card.id} cursor={cursor === card.id} open={isOpen(card) || (picked.has(card.id) && "picked")}>
                            <PickCell>
                              {mayPick(card) && (
                                <Checkbox aria-label={`Select ${card.jobKey}`} checked={picked.has(card.id)} onCheckedChange={(on) => pick([card.id], on)} />
                              )}
                            </PickCell>
                            {href ? (
                              <Link href={href} scroll={false} aria-current={isOpen(card) ? "true" : undefined} className={ROW} {...row}>
                                {cells}
                              </Link>
                            ) : (
                              // A claimed job without a session yet has no run to open, but J and K still stop on it.
                              <div tabIndex={0} className={cn(ROW, "cursor-default")} {...row}>
                                {cells}
                              </div>
                            )}
                          </Line>
                        );
                      })}
                      {waiting.map((task) => (
                        <Line key={task.id} cursor={cursor === task.id} open={task === openTask}>
                          <PickCell />
                          <Link
                            href={taskHref("list", task.key)}
                            scroll={false}
                            aria-label={`Open ${task.key}`}
                            aria-current={task === openTask ? "true" : undefined}
                            data-row={task.id}
                            onFocus={() => setCursor(task.id)}
                            className={cn(ROW, "pe-3 @3xl:pe-3")}
                          >
                            <TaskCells task={task} machine={pinnedTo(task, machines)} repo={taskLabels?.get(task.id)} />
                          </Link>
                          {/* As wide as the spend and the time of a job's row. */}
                          <span className="flex shrink-0 justify-end pe-4 @lg:w-26 @3xl:w-34 @3xl:pe-5">
                            {task.status === "backlog" && <StartButton task={task} machines={[...machines.values()]} />}
                          </span>
                        </Line>
                      ))}
                    </AnimatePresence>
                  </motion.ul>
                )}
              </AnimatePresence>
            </section>
          );
        })}
      </div>
      {chosen.length > 0 && (
        <div data-bottom-bar className="sticky bottom-0 z-10 flex h-12 shrink-0 items-center gap-2 border-t bg-background px-4 @3xl:px-5">
          <Button size="sm" onClick={act} loading={pending}>
            {archived ? <ArchiveRestoreIcon data-icon="inline-start" /> : <ArchiveIcon data-icon="inline-start" />}
            {archived ? "Unarchive" : "Archive"} {chosen.length} {chosen.length === 1 ? "job" : "jobs"}
          </Button>
          <Button size="sm" variant="ghost" onClick={() => setPicked(new Set())} disabled={pending}>
            Clear
          </Button>
        </div>
      )}
    </div>
  );
}
