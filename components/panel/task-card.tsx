"use client";

import { MonitorIcon, PlayIcon, UserIcon } from "lucide-react";
import Link from "next/link";
import { useTransition } from "react";
import { startTask } from "@/app/actions/tasks";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { toastManager } from "@/components/ui/toast";
import type { MachineRow, TaskRow } from "@/db/schema";
import type { TaskOutcome } from "@/lib/task-actions";
import { KIND_LABELS, missingToStart } from "@/lib/task-kinds";
import { issueRef, TASK_LABELS, taskKey, taskPath } from "@/lib/tasks";
import { useCan } from "./access";
import { HIDDEN_MACHINE } from "./cards";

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

/** A person by the part of their email before the @, with the whole address on hover. */
export function Assignee({ email }: { email: string }) {
  return (
    <span className="flex min-w-0 items-center gap-1" title={`Assigned to ${email}`}>
      <UserIcon className="size-3.5 shrink-0" aria-hidden />
      <span className="truncate">{email.split("@")[0]}</span>
    </span>
  );
}

type Startable = Pick<TaskRow, "id" | "number" | "kind" | "description" | "done_when">;

/** Start, or that the task doesn't say enough yet; its page says what is missing. Nothing for a viewer. */
export function StartButton({ task, size = "xs" }: { task: Startable; size?: "xs" | "sm" }) {
  const { pending, run } = useTaskAction();
  const work = useCan("work");
  if (!work) return null;
  const missing = missingToStart(task);
  if (missing.length > 0) {
    return (
      <span className="text-xs text-warning" title={missing.join(" ")}>
        Needs details
      </span>
    );
  }
  return (
    <Button size={size} variant={size === "xs" ? "outline" : "default"} loading={pending} aria-label={`Start ${taskKey(task.number)}`} onClick={() => run(() => startTask(task.id))}>
      <PlayIcon data-icon="inline-start" />
      Start
    </Button>
  );
}

/** A task no runner has claimed: its page on click, and Start while it is only written down. */
export function TaskCard({ task, machines }: { task: TaskRow; machines: ReadonlyMap<string, MachineRow> }) {
  const key = taskKey(task.number);
  const issue = task.issue_url && issueRef(task.issue_url);
  const machine = task.machine_id && (machines.get(task.machine_id)?.name ?? HIDDEN_MACHINE);
  return (
    <div data-card={task.id} className="relative flex flex-col gap-1.5 rounded-lg border bg-card p-2.5 text-left text-sm transition-colors hover:border-input">
      <Link href={taskPath(key)} aria-label={`Open ${key}`} className="absolute inset-0 rounded-lg" />
      <div className="line-clamp-2 font-medium leading-snug text-pretty">{task.title}</div>
      {task.status === "ready" && (
        <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <Spinner className="size-2.5" />
          {machine ? `Waiting for ${machine}` : TASK_LABELS.ready}
        </p>
      )}
      <div className="flex min-h-6 items-center gap-2 text-xs text-muted-foreground">
        <span className="shrink-0 font-mono">{key}</span>
        {issue && (
          <span className="shrink-0" title={`From GitHub issue ${issue.text}`}>
            #{issue.number}
          </span>
        )}
        {task.kind && <span className="shrink-0">{KIND_LABELS[task.kind]}</span>}
        {task.assignee && <Assignee email={task.assignee} />}
        <span className="ms-auto flex shrink-0 items-center gap-2">
          {machine && task.status !== "ready" && (
            <span title={`Runs only on ${machine}`}>
              <MonitorIcon className="size-3.5" aria-label={`Runs only on ${machine}`} />
            </span>
          )}
          {task.status === "backlog" && <StartButton task={task} />}
        </span>
      </div>
    </div>
  );
}

/** The backlog above the list view's jobs. */
export function TaskRows({ tasks }: { tasks: readonly TaskRow[] }) {
  if (tasks.length === 0) return null;
  return (
    <section aria-label="Backlog" className="shrink-0">
      <div className="flex h-9 items-center gap-2 border-b bg-muted/72 px-4 font-medium @3xl:px-5">
        <span className="size-2 rounded-full bg-faint" />
        Backlog
        <span className="text-xs text-muted-foreground tabular-nums">{tasks.length}</span>
      </div>
      <ul>
        {tasks.map((task) => {
          const key = taskKey(task.number);
          return (
            <li key={task.id} className="relative flex h-9 items-center gap-3 border-b px-4 transition-colors hover:bg-accent/60 @3xl:px-5">
              <Link href={taskPath(key)} aria-label={`Open ${key}`} className="absolute inset-0" />
              <span className="w-24 shrink-0 truncate font-mono text-xs text-muted-foreground">{key}</span>
              <span className="min-w-0 flex-1 truncate">{task.title}</span>
              {task.assignee && (
                <span className="hidden max-w-40 text-xs text-muted-foreground @2xl:block">
                  <Assignee email={task.assignee} />
                </span>
              )}
              {task.status === "backlog" ? <StartButton task={task} /> : <span className="text-xs text-muted-foreground">{TASK_LABELS[task.status]}</span>}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
