"use client";

import { CloudIcon, MonitorIcon } from "lucide-react";
import { motion, useReducedMotion } from "motion/react";
import Link from "next/link";
import { Badge } from "@/components/ui/badge";
import { Spinner } from "@/components/ui/spinner";
import type { AgentRow, RunRow } from "@/db/schema";
import type { SandboxState } from "@/lib/execution";
import type { Tracking } from "@/lib/harness";
import { activityHref } from "@/lib/run-links";
import { cn } from "@/lib/utils";
import { groupOf } from "./board-columns";
import { cardStatus, outcomeStatus, type CardStatus } from "./card-status";
import { cardHref, HIDDEN_MACHINE, whereLine, type BoardCard } from "./cards";
import { formatUsd, runCost, runTitle, shortId } from "./format";
import { ModelChip } from "./model-chip";
import { MAIN_PATH, STAGE_META } from "./stages";
import { Assignee } from "./task-card";
import { Age } from "./time";

/** The stages a job works through before it is merged. */
const STEPS = MAIN_PATH.filter((stage) => stage !== "merged");

const cardClass = (selected: boolean, cursor = false) =>
  cn(
    "relative flex flex-col gap-1 rounded-lg border bg-card p-2.5 text-left text-sm transition-colors hover:border-input",
    cursor && "border-input bg-accent/60",
    selected && "border-primary ring-1 ring-primary",
  );

const spring = { type: "spring", stiffness: 500, damping: 40 } as const;

const OVERLAY = "absolute inset-0 rounded-lg outline-none focus-visible:ring-2 focus-visible:ring-ring";

/** The ring on a card that just changed stage: it fades over two seconds, or with reduced motion stays and then goes. */
function Highlight({ onDone }: { onDone: () => void }) {
  const still = useReducedMotion();
  return (
    <motion.span
      aria-hidden
      data-highlight
      className="pointer-events-none absolute -inset-px rounded-lg ring-2 ring-primary/60"
      initial={{ opacity: 1 }}
      animate={{ opacity: 0 }}
      transition={still ? { duration: 0, delay: 2 } : { duration: 2, ease: "easeIn" }}
      onAnimationComplete={onDone}
    />
  );
}

/** What the given runs cost, their subagents included. */
const attemptCost = (runs: readonly RunRow[], agents: readonly AgentRow[]) =>
  runs.reduce((sum, run) => sum + runCost(run, agents.filter((a) => a.session_id === run.session_id)), 0);

function AgentsAndCost({
  runs,
  agents,
  allRuns,
}: {
  runs: readonly RunRow[];
  agents: readonly AgentRow[];
  /** Every attempt's runs, when they differ from the current attempt's. */
  allRuns?: readonly RunRow[];
}) {
  const running = agents.filter((a) => a.status === "running").length;
  const costOf = (list: readonly RunRow[]) => attemptCost(list, agents);
  const cost = costOf(runs);
  const total = allRuns && allRuns.length !== runs.length ? costOf(allRuns) : undefined;
  return (
    <>
      {agents.length > 0 && (
        <span>
          {running > 0 ? `${running}/${agents.length}` : agents.length} agents
        </span>
      )}
      <span className="font-mono" title={total !== undefined ? "spend of this attempt" : undefined}>
        {formatUsd(cost)}
      </span>
      {total !== undefined && <span className="font-mono text-faint">all attempts {formatUsd(total)}</span>}
    </>
  );
}

const TRACKING_HINT: Record<Tracking, string | undefined> = {
  full: undefined,
  stages: "The runner reads this harness's cost from its session logs; it shows once usage is read and the model has a price.",
  none: "This harness reports no stages, agents or cost; check the run in T3.",
};

const SANDBOX_HINT: Record<SandboxState, string> = {
  running: "Runs in its own cloud sandbox",
  hibernated: "The sandbox is snapshotted while the job waits; it wakes when the job needs it",
};

/** Where a sandboxed job's sandbox is: running, or hibernated as a snapshot. `bare` drops the word sandbox for a line that says it already. */
export function SandboxBadge({ state, bare = false }: { state: SandboxState; bare?: boolean }) {
  return (
    <Badge variant="outline" className="gap-1.5 rounded-md font-normal text-muted-foreground" title={SANDBOX_HINT[state]}>
      <span className={cn("size-1.5 rounded-full", state === "running" ? "bg-success" : "bg-muted-foreground/50")} />
      {bare ? state : `Sandbox · ${state}`}
    </Badge>
  );
}

/** Cost of the attempt, or why there is none. */
function CardCost({ card, agents }: { card: BoardCard; agents: readonly AgentRow[] }) {
  const tracking = card.harness?.tracking ?? "full";
  if (tracking === "full") {
    const cost = formatUsd(attemptCost(card.attemptRuns, agents));
    return (
      <span className="ms-auto shrink-0 font-mono" title="Spend of this attempt">
        {cost}
      </span>
    );
  }
  const text = tracking === "stages" ? "cost unknown" : "not tracked";
  return (
    <span className="ms-auto min-w-0 truncate" title={`${text} · ${TRACKING_HINT[tracking]}`}>
      {text}
    </span>
  );
}

/** Where the attempt runs, with a dot for its sandbox's state. */
function Where({ card, machineName }: { card: BoardCard; machineName: string | null }) {
  if (!card.runsOn) return null;
  const local = card.runsOn.kind === "local";
  const sandbox = card.runsOn.kind === "modal" ? card.runsOn.sandbox : null;
  const Icon = local ? MonitorIcon : CloudIcon;
  return (
    <span className="flex min-w-0 items-center gap-1">
      <Icon className="size-3.5 shrink-0" aria-hidden />
      <span className="truncate">{local ? (machineName ?? HIDDEN_MACHINE) : "Cloud sandbox"}</span>
      {sandbox && <span role="img" className={cn("size-1.5 shrink-0 rounded-full", sandbox === "running" ? "bg-success" : "bg-muted-foreground/50")} aria-label={sandbox} />}
    </span>
  );
}

/** The stage a job is working in, and how far along the way to a merge that is. */
function Progress({ card }: { card: BoardCard }) {
  const step = STEPS.findIndex((stage) => stage === card.stage);
  const { label } = STAGE_META[card.stage];
  return (
    <>
      {card.latest?.status === "active" && <Spinner className="size-2.5 shrink-0 text-muted-foreground" aria-hidden />}
      <span className="shrink-0">{label}</span>
      <span role="img" aria-label={`Step ${step + 1} of ${STEPS.length}`} className="flex max-w-28 min-w-12 flex-1 gap-0.5">
        {STEPS.map((stage, i) => (
          <span key={stage} className={cn("h-1 flex-1 rounded-full", i <= step ? "bg-primary" : "bg-border")} />
        ))}
      </span>
    </>
  );
}

const Status = ({ status }: { status: CardStatus }) => (
  // Static, so a click on it reaches the card's link.
  <Badge variant={status.tone} size="sm" className="static" title={status.title} data-status={status.label}>
    {status.busy && <Spinner className="size-2.5" aria-hidden />}
    {status.label}
  </Badge>
);

/** A card's line of small facts, on two lines when one doesn't hold them. */
const LINE = "flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground";

export function StageCard({
  card,
  agents,
  selected,
  machineName,
  repoLabel,
  t3Href,
  cursor,
  onFocus,
  layoutDependency,
  move,
  onHighlightEnd,
}: {
  card: BoardCard;
  agents: readonly AgentRow[];
  selected: boolean;
  /** The board's keys stand on it. */
  cursor: boolean;
  onFocus: () => void;
  /** Changes when a card changes stage, which is the only time a card slides. */
  layoutDependency: string;
  /** Set while the card is highlighted; each move has its own, so another one starts the highlight over. */
  move?: number;
  onHighlightEnd: () => void;
  machineName: string | null;
  /** Shown only while more than one repo has jobs. */
  repoLabel?: string;
  /** The job's thread in its machine's T3, for a stop that couldn't be confirmed. */
  t3Href?: string;
}) {
  const href = cardHref(card, "board");
  const group = groupOf(card);
  const status = group === "working" ? cardStatus(card) : outcomeStatus(card);
  const links = (
    <>
      {card.stop?.view.kind === "unconfirmed" && t3Href && (
        <a href={t3Href} aria-label="Open in T3" title="Open in T3" className="relative shrink-0 underline underline-offset-2">
          T3
        </a>
      )}
      {card.prUrl && card.prNumber !== null && (
        <a href={card.prUrl} target="_blank" rel="noreferrer" aria-label={`Pull request #${card.prNumber}`} className="relative shrink-0 underline-offset-2 hover:underline">
          #{card.prNumber}
        </a>
      )}
    </>
  );
  return (
    <motion.div
      layoutId={card.id}
      layout="position"
      layoutDependency={layoutDependency}
      transition={spring}
      data-card={card.id}
      className={cn(cardClass(selected, cursor), "gap-1.5", move !== undefined && "z-10")}
    >
      {href ? (
        <Link
          href={href}
          scroll={false}
          aria-label={`Open ${card.jobKey ?? card.title}`}
          title={[card.runsOn && whereLine(card.runsOn, machineName), card.harness?.name, card.model].filter(Boolean).join(" · ") || undefined}
          data-row={card.id}
          onFocus={onFocus}
          className={OVERLAY}
        />
      ) : (
        <div role="group" tabIndex={0} aria-label={card.jobKey ?? card.title} data-row={card.id} onFocus={onFocus} className={OVERLAY} />
      )}
      <div className="flex min-w-0 items-center gap-2 whitespace-nowrap text-xs text-muted-foreground">
        <span className="shrink-0 font-mono">{card.jobKey ?? card.id.slice(0, 8)}</span>
        {repoLabel && (
          <span className="min-w-8 truncate" title={repoLabel}>
            {repoLabel}
          </span>
        )}
        {card.attempt > 1 && <span className="shrink-0">attempt {card.attempt}</span>}
        <span className="ms-auto shrink-0">
          <Age since={card.stageAt} label={STAGE_META[card.stage].label} />
        </span>
      </div>
      <div className="line-clamp-2 font-medium leading-snug wrap-anywhere">{card.title}</div>
      {group === "working" ? (
        <>
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs">
            <Progress card={card} />
            {status && status.label !== "Working" && <Status status={status} />}
          </div>
          <div className={LINE}>
            {links}
            {card.person && <Assignee email={card.person} />}
            <Where card={card} machineName={machineName} />
            <CardCost card={card} agents={agents} />
          </div>
        </>
      ) : (
        <>
          <div className={LINE}>
            {status && <Status status={status} />}
            {links}
            {group === "done" && <CardCost card={card} agents={agents} />}
          </div>
          {card.needs && (
            <>
              <p className="line-clamp-2 text-xs text-muted-foreground wrap-anywhere">{card.needs.why}</p>
              <div className={LINE}>
                {card.person && <Assignee email={card.person} />}
                <Where card={card} machineName={machineName} />
                <CardCost card={card} agents={agents} />
              </div>
            </>
          )}
        </>
      )}
      {move !== undefined && <Highlight key={move} onDone={onHighlightEnd} />}
    </motion.div>
  );
}

export function RunCard({
  run,
  agents,
  selected,
}: {
  run: RunRow;
  agents: readonly AgentRow[];
  selected: boolean;
}) {
  return (
    <Link
      href={activityHref(run.session_id)}
      scroll={false}
      className={cn(cardClass(selected), run.status === "ended" && "opacity-60")}
    >
      <div className="flex items-center gap-1.5 font-mono text-xs text-faint">
        {run.status === "active" && <Spinner className="size-2.5" />}
        {run.job_key ?? shortId(run.session_id)}
      </div>
      <div className="line-clamp-2 font-medium">{runTitle(run)}</div>
      <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
        <Badge variant="outline" className="rounded-md font-normal">
          {run.status}
        </Badge>
        <ModelChip model={run.model} />
        <AgentsAndCost runs={[run]} agents={agents} />
      </div>
      {run.repo && (
        <div className="truncate font-mono text-xs text-faint">
          {run.repo}
          {run.branch ? ` · ${run.branch}` : ""}
        </div>
      )}
    </Link>
  );
}
