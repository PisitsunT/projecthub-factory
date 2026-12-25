"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { CheckIcon, ExternalLinkIcon, InboxIcon, PencilIcon, UndoIcon, XIcon } from "lucide-react";
import Link from "next/link";
import { useMemo, useState, useTransition } from "react";
import { useForm } from "react-hook-form";
import { backlogTask, cancelTask, editTask, finishTask } from "@/app/actions/tasks";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogFooter, DialogHeader, DialogPanel, DialogPopup, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Spinner } from "@/components/ui/spinner";
import { toastManager } from "@/components/ui/toast";
import type { JobRow, MachineRow, TaskCommentRow, TaskRow } from "@/db/schema";
import { reportedHarnesses } from "@/lib/machine";
import { newJobSchema, type NewJob } from "@/lib/new-job-schema";
import type { Person } from "@/lib/people";
import { KIND_LABELS, missingToStart, repoProblem } from "@/lib/task-kinds";
import { EDITABLE, FINISHABLE, issueRef, ownsTask, TASK_LABELS, taskImages, taskKey, taskRepo } from "@/lib/tasks";
import { ticketOverrides } from "@/lib/ticket-overrides";
import { useCanIn, useMe } from "./access";
import { HIDDEN_MACHINE } from "./cards";
import { jobsHref } from "./job-view";
import type { PanelRepo } from "./live-panel";
import { PanelFooter, PanelHeader } from "./panel-header";
import { useFeed, type Feed } from "./sealed";
import { STAGE_META } from "./stages";
import { StartButton, useTaskAction } from "./task-card";
import { TaskFields, useTaskImages, type TaskChoices } from "./task-fields";
import { ShortTime } from "./time";

/** The text as written, with the images stored beside the task shown in place. */
function TaskText({ text }: { text: string }) {
  // split keeps the pattern's three groups: the alt text, the path and the id.
  const parts = text.split(taskImages());
  return (
    <div className="flex flex-col gap-3 text-sm">
      {parts.map((part, i) => {
        if (i % 4 === 0) return part.trim() ? <p key={i} className="whitespace-pre-wrap break-words">{part.trim()}</p> : null;
        if (i % 4 !== 2) return null;
        return (
          <a key={i} href={part} target="_blank" rel="noreferrer" className="w-fit">
            {/* Served from the panel's own database to a session; next/image would fetch it without a session. */}
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={part} alt={parts[i - 1]} className="max-h-96 max-w-full rounded-md border object-contain" />
          </a>
        );
      })}
    </div>
  );
}

function EditButton({ task, choices }: { task: TaskRow; choices: TaskChoices }) {
  const [open, setOpen] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  const current = (): NewJob => {
    const { provider, execution } = ticketOverrides(task.overrides, choices.harnesses);
    return {
      requestId: task.id,
      title: task.title,
      description: task.description,
      kind: task.kind ?? undefined,
      doneWhen: task.done_when ?? "",
      repo: taskRepo(task, choices.repos),
      provider,
      execution,
      assignee: task.assignee ?? undefined,
      machineId: task.machine_id ?? undefined,
    };
  };
  const form = useForm<NewJob>({ resolver: zodResolver(newJobSchema), defaultValues: current() });
  const images = useTaskImages(form);
  const busy = pending || images.uploading;
  const submit = form.handleSubmit((values) => {
    setFailure(null);
    startTransition(async () => {
      const outcome = await editTask(task.id, values);
      if (!outcome.ok) return setFailure(outcome.message);
      toastManager.add({ type: "success", title: outcome.message });
      setOpen(false);
    });
  });
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (pending) return;
        setOpen(next);
        if (!next) return;
        form.reset(current());
        images.clear();
        setFailure(null);
      }}
    >
      <DialogTrigger render={<Button size="sm" variant="outline" />}>
        <PencilIcon data-icon="inline-start" />
        Edit
      </DialogTrigger>
      <DialogPopup className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Edit {taskKey(task.number)}</DialogTitle>
        </DialogHeader>
        <form onSubmit={submit} className="contents">
          <DialogPanel className="flex flex-col gap-5">
            <TaskFields form={form} images={images} choices={choices} unassigned="nobody" />
            {failure && (
              <p role="alert" className="text-sm text-destructive">
                {failure}
              </p>
            )}
          </DialogPanel>
          <DialogFooter>
            <DialogClose disabled={pending} render={<Button variant="outline" />}>
              Cancel
            </DialogClose>
            <Button type="submit" disabled={busy}>
              {busy && <Spinner data-icon="inline-start" />}
              {images.uploading ? "Uploading images" : "Save"}
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}

function CancelButton({ task, running }: { task: TaskRow; running: boolean }) {
  const [open, setOpen] = useState(false);
  const { pending, run } = useTaskAction();
  const key = taskKey(task.number);
  return (
    <AlertDialog open={open} onOpenChange={setOpen}>
      <AlertDialogTrigger render={<Button size="sm" variant="destructive-outline" loading={pending} />}>
        <XIcon data-icon="inline-start" />
        {running ? "Stop" : "Cancel task"}
      </AlertDialogTrigger>
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>{running ? `Stop ${key}?` : `Cancel ${key}?`}</AlertDialogTitle>
          <AlertDialogDescription>
            {running
              ? "Stops the agent, marks the job failed and cancels the task. A pull request it opened stays open."
              : "Takes the task off the Board. Move to backlog brings it back."}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogClose render={<Button variant="outline" />}>Keep it</AlertDialogClose>
          <Button
            variant="destructive"
            onClick={() => {
              setOpen(false);
              run(() => cancelTask(task.id));
            }}
          >
            {running ? "Stop the job" : "Cancel the task"}
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}

function Fact({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="truncate text-sm">{children}</dd>
    </div>
  );
}

/** One Board task: what it asks for, who has it, what was said on it, and what can be done with it now. */
export function TaskDetail({
  id,
  task: taskFeed,
  comments: commentFeed,
  jobs,
  machines,
  registry,
  people,
}: {
  id: string;
  task: Feed<TaskRow>;
  comments: Feed<TaskCommentRow>;
  jobs: Feed<JobRow>;
  machines: Feed<MachineRow>;
  registry: readonly PanelRepo[];
  people: readonly Person[];
}) {
  const { rows: taskRows, status } = useFeed(taskFeed, `/api/live/tasks/${id}`);
  const { rows: comments } = useFeed(commentFeed, `/api/live/tasks/${id}/comments`);
  const { rows: jobRows } = useFeed(jobs, "/api/live/jobs");
  const { rows: machineRows } = useFeed(machines, "/api/live/machines");
  const harnesses = useMemo(() => (reportedHarnesses(machineRows, 0) ?? []).filter((h) => h.enabled), [machineRows]);
  const { pending, run } = useTaskAction();
  const task = taskRows[0];
  const work = useCanIn("work", task?.project);
  const manage = useCanIn("manage", task?.project);
  const me = useMe();
  if (!task) {
    return (
      <>
        <PanelHeader title="Task" />
        <p className="flex-1 p-5 text-sm text-muted-foreground">This task is no longer on the Board.</p>
        <PanelFooter status={status} />
      </>
    );
  }
  const key = taskKey(task.number);
  const job = jobRows.find((j) => j.key === key);
  const running = job !== undefined && job.stage !== "failed" && job.stage !== "merged";
  const machine = task.machine_id && (machineRows.find((m) => m.id === task.machine_id)?.name ?? HIDDEN_MACHINE);
  const choices: TaskChoices = { harnesses, repos: registry, machines: machineRows, people };
  const asked = [...task.overrides.harness, ...task.overrides.runsOn].join(" · ");
  const wrongRepo = repoProblem(task, registry);
  const problems = task.status === "backlog" ? [...missingToStart(task), ...(wrongRepo ? [wrongRepo] : [])] : [];

  return (
    <>
      <PanelHeader title={key} />
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex w-full max-w-3xl flex-col gap-6 p-4 md:p-6">
          <div className="flex flex-col gap-3">
            <h2 className="text-lg font-semibold text-pretty">{task.title}</h2>
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant="outline" className="rounded-md font-normal">
                {TASK_LABELS[task.status]}
              </Badge>
              {job && (
                <Badge variant="outline" className="gap-1.5 rounded-md font-normal">
                  <span className={`size-1.5 rounded-full ${STAGE_META[job.stage].dot}`} />
                  {STAGE_META[job.stage].label}
                  {job.attempt > 1 && ` · attempt ${job.attempt}`}
                </Badge>
              )}
              {task.issue_url && (
                <Button size="sm" variant="ghost" render={<a href={task.issue_url} target="_blank" rel="noreferrer" />}>
                  {issueRef(task.issue_url)?.text ?? "GitHub issue"}
                  <ExternalLinkIcon data-icon="inline-end" />
                </Button>
              )}
              {job?.session_id && (
                <Button size="sm" variant="ghost" render={<Link href={jobsHref("board", job.session_id)} />}>
                  Open run
                </Button>
              )}
              {job?.pr_url && (
                <Button size="sm" variant="ghost" render={<a href={job.pr_url} target="_blank" rel="noreferrer" />}>
                  Pull request
                  <ExternalLinkIcon data-icon="inline-end" />
                </Button>
              )}
            </div>
            {work && <div className="flex flex-wrap items-center gap-2">
              {task.status === "backlog" && problems.length === 0 && <StartButton task={task} machines={machineRows} size="sm" />}
              {job && (job.stage === "waiting" || job.stage === "failed") && !job.dismissed_at && (
                <Button size="sm" render={<Link href={`/inbox?job=${key}`} />}>
                  <InboxIcon data-icon="inline-start" />
                  {job.stage === "waiting" ? "Answer in the inbox" : "Retry in the inbox"}
                </Button>
              )}
              {!running && (task.status === "ready" || task.status === "failed" || task.status === "canceled" || (task.status === "done" && job?.stage !== "merged")) && (
                <Button size="sm" variant="outline" loading={pending} onClick={() => run(() => backlogTask(task.id))}>
                  <UndoIcon data-icon="inline-start" />
                  Move to backlog
                </Button>
              )}
              {!running && EDITABLE.includes(task.status) && <EditButton task={task} choices={{ ...choices, people: manage || ownsTask(me, task.created_by) ? people : null }} />}
              {!running && FINISHABLE.includes(task.status) && (
                <Button size="sm" variant="outline" loading={pending} onClick={() => run(() => finishTask(task.id))}>
                  <CheckIcon data-icon="inline-start" />
                  Mark as done
                </Button>
              )}
              {task.status !== "done" && task.status !== "canceled" && <CancelButton task={task} running={running} />}
            </div>}
            {problems.length > 0 && (
              <div className="text-sm text-warning">
                <p>Before it can start:</p>
                <ul className="list-disc ps-5">
                  {problems.map((problem) => (
                    <li key={problem}>{problem}</li>
                  ))}
                </ul>
              </div>
            )}
          </div>
          <dl className="grid grid-cols-2 gap-4 border-y py-4 sm:grid-cols-5">
            <Fact label="Kind of work">{task.kind ? KIND_LABELS[task.kind] : "Not said"}</Fact>
            <Fact label="Assignee">{task.assignee ?? "Nobody"}</Fact>
            <Fact label="Machine">{machine ?? "Any"}</Fact>
            <Fact label="Repository">{task.overrides.repository.join(", ") || "Default"}</Fact>
            <Fact label="Harness and place">{asked || "Settings default"}</Fact>
          </dl>
          <section aria-label="Description">{task.description.trim() ? <TaskText text={task.description} /> : <p className="text-sm text-muted-foreground">No description.</p>}</section>
          {task.done_when && (
            <section aria-label="Done when" className="flex flex-col gap-3">
              <h3 className="font-medium">Done when</h3>
              <TaskText text={task.done_when} />
            </section>
          )}
          <section aria-label="Activity" className="flex flex-col gap-3">
            <h3 className="font-medium">Activity</h3>
            <p className="text-xs text-muted-foreground">
              Added by {task.created_by} · <ShortTime date={task.created_at} />
            </p>
            {/* The query reads the newest; they are shown oldest first. */}
            {[...comments].reverse().map((comment) => (
              <article key={comment.id} className="flex flex-col gap-1.5 rounded-lg border bg-card p-3">
                <p className="text-xs text-muted-foreground">
                  {comment.author} · <ShortTime date={comment.created_at} />
                </p>
                <TaskText text={comment.body} />
              </article>
            ))}
          </section>
        </div>
      </div>
      <PanelFooter status={status} />
    </>
  );
}
