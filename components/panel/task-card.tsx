"use client";

import { CheckIcon, ChevronDownIcon, MonitorIcon, PlayIcon, UserIcon } from "lucide-react";
import Link from "next/link";
import { useTransition } from "react";
import { startTask } from "@/app/actions/tasks";
import { Button } from "@/components/ui/button";
import { Menu, MenuGroup, MenuGroupLabel, MenuItem, MenuPopup, MenuTrigger } from "@/components/ui/menu";
import { Spinner } from "@/components/ui/spinner";
import { toastManager } from "@/components/ui/toast";
import type { MachineRow, TaskRow } from "@/db/schema";
import { isOnline } from "@/lib/machine";
import { machineChoices, type MachineChoices, type PickableMachine } from "@/lib/machine-choices";
import type { TaskOutcome } from "@/lib/task-actions";
import { KIND_LABELS, missingToStart } from "@/lib/task-kinds";
import { issueRef, TASK_LABELS } from "@/lib/tasks";
import { cn } from "@/lib/utils";
import { useCanIn, useMe } from "./access";
import { HIDDEN_MACHINE } from "./cards";
import { taskHref } from "./job-view";
import { useNow } from "./time";

/** Runs one task action at a time and says how it went. */
export function useTaskAction() {
  const [pending, startTransition] = useTransition();
  const run = (send: () => Promise<TaskOutcome>) =>
    startTransition(async () => {
      const outcome = await send().catch((e: unknown): TaskOutcome => ({ ok: false, message: e instanceof Error ? e.message : String(e) }));
      toastManager.add({ type: outcome.ok ? "success" : "error", title: outcome.message });
    });
  return { pending, run };
}

/** A person by the part of their email before the @, or "you", with the whole address on hover. */
export function Assignee({ email }: { email: string }) {
  const me = useMe();
  return (
    <span className="flex min-w-0 items-center gap-1" title={`Assigned to ${email}`}>
      <UserIcon className="size-3.5 shrink-0" aria-hidden />
      <span className="truncate">{email === me ? "you" : email.split("@")[0]}</span>
    </span>
  );
}

type Startable = Pick<TaskRow, "id" | "key" | "kind" | "description" | "done_when" | "assignee" | "machine_id" | "project">;

const CLOCK_TICK_MS = 30_000;

/** Whose a machine is and that it is off, for a list to pick from. */
export function machineNote({ whose, seen }: MachineChoices["options"][number], now: number | null) {
  return [whose, now !== null && !isOnline(seen, now) && "offline"].filter(Boolean).join(" · ");
}

/** Start where the task is set to run, or on the machine picked from the menu beside it. */
function StartOn({ task, machines, size }: { task: Startable; machines: readonly PickableMachine[]; size: "xs" | "sm" }) {
  const { pending, run } = useTaskAction();
  const me = useMe();
  const now = useNow(CLOCK_TICK_MS);
  const { any, options } = machineChoices(machines, me, task.assignee, task.project);
  const { key } = task;
  const variant = size === "xs" ? "outline" : "default";
  // One of someone else's isn't in the list, and Start doesn't keep it on a task of the viewer's.
  const dropped = task.machine_id !== null && (task.assignee ?? me) === me && !options.some((o) => o.id === task.machine_id);
  const current = dropped ? null : task.machine_id;
  const mark = (id: string | null) => <CheckIcon className={cn("size-4", current !== id && "invisible")} aria-hidden />;
  return (
    <span className="relative inline-flex items-center gap-1">
      <Button size={size} variant={variant} loading={pending} aria-label={`Start ${key}`} onClick={() => run(() => startTask(task.id))}>
        <PlayIcon data-icon="inline-start" />
        Start
      </Button>
      {options.length > 0 && (
        <Menu>
          <MenuTrigger render={<Button size={size === "xs" ? "icon-xs" : "icon-sm"} variant={variant} disabled={pending} aria-label={`Pick a machine and start ${key}`} title="Start on" />}>
            <ChevronDownIcon />
          </MenuTrigger>
          <MenuPopup align="end" className="min-w-56">
            <MenuGroup>
              <MenuGroupLabel>Start on</MenuGroupLabel>
              <MenuItem onClick={() => run(() => startTask(task.id, null))}>
                {mark(null)}
                {any}
              </MenuItem>
              {options.map((option) => (
                <MenuItem key={option.id} onClick={() => run(() => startTask(task.id, option.id))}>
                  {mark(option.id)}
                  <span className="min-w-0 truncate">{option.name}</span>
                  <span className="ms-auto ps-4 text-xs text-muted-foreground">{machineNote(option, now)}</span>
                </MenuItem>
              ))}
            </MenuGroup>
          </MenuPopup>
        </Menu>
      )}
    </span>
  );
}

/** Start, or that the task doesn't say enough yet; its page says what is missing. Nothing for a viewer. */
export function StartButton({ task, machines, size = "xs" }: { task: Startable; machines: readonly PickableMachine[]; size?: "xs" | "sm" }) {
  const work = useCanIn("work", task.project);
  if (!work) return null;
  const missing = missingToStart(task);
  if (missing.length > 0) {
    return (
      <span className="text-xs text-warning" title={missing.join(" ")}>
        Needs details
      </span>
    );
  }
  return <StartOn task={task} machines={machines} size={size} />;
}

/** The only machine a task may run on, by name; null when any may. */
export const pinnedTo = (task: Pick<TaskRow, "machine_id">, machines: ReadonlyMap<string, MachineRow>) =>
  task.machine_id && (machines.get(task.machine_id)?.name ?? HIDDEN_MACHINE);

/** What a task that was started waits for. */
export const waitingFor = (machine: string | null) => (machine ? `Waiting for ${machine}` : TASK_LABELS.ready);

export const cardClass = (selected: boolean, cursor = false) =>
  cn(
    "relative flex flex-col gap-1 rounded-lg border bg-card p-2.5 text-left text-sm transition-colors hover:border-input",
    cursor && "border-input bg-accent/60",
    selected && "border-primary ring-1 ring-primary",
  );

/** A task no runner has claimed: opens beside the board on click, with Start while it is only written down. */
export function TaskCard({
  task,
  machines,
  repoLabel,
  selected,
  cursor,
  onFocus,
}: {
  task: TaskRow;
  machines: ReadonlyMap<string, MachineRow>;
  /** Shown only while more than one repo has jobs. */
  repoLabel?: string;
  /** Open in the side panel. */
  selected: boolean;
  /** The board's keys stand on it. */
  cursor: boolean;
  onFocus: () => void;
}) {
  const { key } = task;
  const issue = task.issue_url && issueRef(task.issue_url);
  const machine = pinnedTo(task, machines);
  return (
    <div data-card={task.id} className={cn(cardClass(selected, cursor), "gap-1.5")}>
      <Link href={taskHref("board", key)} scroll={false} aria-label={`Open ${key}`} aria-current={selected ? "true" : undefined}data-row={task.id} onFocus={onFocus} className="absolute inset-0 rounded-lg outline-none focus-visible:ring-2 focus-visible:ring-ring" />
      <div className="flex min-w-0 items-center gap-2 whitespace-nowrap text-xs text-muted-foreground">
        <span className="shrink-0 font-mono">{key}</span>
        {repoLabel && (
          <span className="min-w-8 truncate" title={repoLabel}>
            {repoLabel}
          </span>
        )}
      </div>
      <div className="line-clamp-2 font-medium leading-snug wrap-anywhere">{task.title}</div>
      {task.status === "ready" && (
        <p className="flex items-center gap-1.5 text-xs">
          <Spinner className="size-2.5 text-muted-foreground" />
          {waitingFor(machine)}
        </p>
      )}
      <div className="flex min-h-6 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
        {task.kind && <span className="shrink-0">{KIND_LABELS[task.kind]}</span>}
        {issue && (
          <span className="shrink-0" title={`From GitHub issue ${issue.text}`}>
            Issue #{issue.number}
          </span>
        )}
        {task.issue_edit && <span className="shrink-0 text-warning">Issue changed</span>}
        {task.assignee && <Assignee email={task.assignee} />}
        {machine && task.status !== "ready" && (
          <span title={`Runs only on ${machine}`} className="flex min-w-0 items-center gap-1">
            <MonitorIcon className="size-3.5 shrink-0" aria-label="Runs only on" />
            <span className="truncate">{machine}</span>
          </span>
        )}
        {task.status === "backlog" && (
          <span className="ms-auto flex shrink-0">
            <StartButton task={task} machines={[...machines.values()]} />
          </span>
        )}
      </div>
    </div>
  );
}
