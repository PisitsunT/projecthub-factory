"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { CheckIcon, EllipsisIcon, ExternalLinkIcon, InboxIcon, PencilIcon, PlusIcon, UndoIcon, XIcon } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { use, useEffect, useMemo, useState, useTransition, type ReactNode } from "react";
import { useForm } from "react-hook-form";
import { acceptIssueEdit, backlogTask, cancelTask, editTask, finishTask } from "@/app/actions/tasks";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "@/components/ui/menu";
import { Spinner } from "@/components/ui/spinner";
import { toastManager } from "@/components/ui/toast";
import type { JobRow, MachineRow, TaskCommentRow, TaskRow } from "@/db/schema";
import { sameTeam, type AgentTeam } from "@/lib/agent-team";
import type { Harness } from "@/lib/harness";
import { reportedHarnesses } from "@/lib/machine";
import { newJobSchema, type NewJob } from "@/lib/new-job-schema";
import type { Person } from "@/lib/people";
import { KIND_LABELS, missingToStart, repoProblem } from "@/lib/task-kinds";
import { EDITABLE, FINISHABLE, issueRef, ownsTask, TASK_LABELS, taskImages, taskRepo, type IssueEdit } from "@/lib/tasks";
import { ticketOverrides } from "@/lib/ticket-overrides";
import { cn } from "@/lib/utils";
import { useCanIn, useMe } from "./access";
import { HIDDEN_MACHINE } from "./cards";
import { dropDraft, keepDraft, readDraft, useHasDraft } from "./drafts";
import { FullViewToggle, leaveOnEscape, type FullView } from "./full-view";
import { jobsHref, type JobView } from "./job-view";
import { PANE_BODY } from "./list-page";
import type { PanelRepo } from "./live-panel";
import { FormBar, NewJobLink } from "./new-job";
import { PanelFooter, PanelHeader } from "./panel-header";
import { useFeed, type Feed } from "./sealed";
import { STAGE_META } from "./stages";
import { StartButton, useTaskAction, waitingFor } from "./task-card";
import { TaskFields, useTaskImages, type TaskChoices } from "./task-fields";
import { ShortTime } from "./time";

/** The text as written, with the images stored beside the task shown in place. */
function TaskText({ text }: { text: string }) {
  // split keeps the pattern's three groups: the alt text, the path and the id.
  const parts = text.split(taskImages());
  return (
    <div className="flex flex-col gap-3 text-sm">
      {parts.map((part, i) => {
        if (i % 4 === 0) return part.trim() ? <p key={i} className="whitespace-pre-wrap wrap-anywhere">{part.trim()}</p> : null;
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

const editDraft = (task: TaskRow) => `edit ${task.id}`;

const FIELDS = {
  title: "title",
  description: "description",
  kind: "kind of work",
  doneWhen: "Done when",
  repo: "repository",
  provider: "harness",
  execution: "place to run",
  assignee: "assignee",
  machineId: "machine",
  agentTeam: "agents",
} as const satisfies Partial<Record<keyof NewJob, string>>;
type EditField = keyof typeof FIELDS;
/** Empty when cleared; the others are left out. */
const TEXTS: readonly EditField[] = ["title", "description", "doneWhen"];
/** The fields someone changed, each with what it said before; null is left out. Only those, so the rest shows what the task says by then. */
type EditDraft = { field: EditField; from: FieldValue; to: FieldValue }[];
type FieldValue = string | AgentTeam | null;

const sameValue = (a: FieldValue, b: FieldValue) => a === b || (typeof a === "object" && typeof b === "object" && sameTeam(a, b));

function changesIn(saved: NewJob, now: NewJob): EditDraft {
  return (Object.keys(FIELDS) as EditField[]).flatMap((field) => {
    const [from, to] = [saved[field] || null, now[field] || null];
    return sameValue(from, to) ? [] : [{ field, from, to }];
  });
}

/** The task's own form, filled in with what it says as it opens and what was changed and not saved before. */
function TaskEditor({ task, choices, controls, onDone }: { task: TaskRow; choices: TaskChoices; controls: ReactNode; onDone: () => void }) {
  const [failure, setFailure] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  const { provider, execution } = ticketOverrides(task.overrides, choices.harnesses);
  const me = useMe();
  const draft = editDraft(task);
  const [saved] = useState<NewJob>(() => ({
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
    agentTeam: task.agent_team ?? undefined,
  }));
  const [kept] = useState(() => readDraft<EditDraft>(me, draft) ?? []);
  /** What someone else changed under the kept edit, which Save would replace. */
  const overtaken = kept.filter(({ field, from, to }) => !sameValue(saved[field] || null, from) && !sameValue(saved[field] || null, to)).map(({ field }) => FIELDS[field]);
  const form = useForm<NewJob>({
    resolver: zodResolver(newJobSchema),
    defaultValues: { ...saved, ...Object.fromEntries(kept.map(({ field, to }) => [field, to ?? (TEXTS.includes(field) ? "" : undefined)])) },
  });
  const images = useTaskImages(form);
  const changed = useHasDraft(me, draft);
  useEffect(
    () =>
      form.subscribe({
        formState: { values: true },
        callback: ({ values }) => {
          const changes = changesIn(saved, values);
          if (changes.length > 0) keepDraft(me, draft, `Edit ${task.key}`, changes);
          else dropDraft(me, draft);
        },
      }),
    [form, saved, me, draft, task.key],
  );
  const busy = pending || images.uploading;
  const submit = form.handleSubmit((values) => {
    setFailure(null);
    const sent = readDraft(me, draft);
    startTransition(async () => {
      const outcome = await editTask(task.id, values).catch((e: unknown) => ({ ok: false, message: e instanceof Error ? e.message : String(e) }));
      if (!outcome.ok) return setFailure(outcome.message);
      // Unless it was closed while saving, opened again and changed further.
      if (readDraft(me, draft) === sent) dropDraft(me, draft);
      toastManager.add({ type: "success", title: outcome.message });
      onDone();
    });
  });
  return (
    <form
      aria-label={`Edit ${task.key}`}
      onSubmit={submit}
      onKeyDown={leaveOnEscape(() => {
        if (!pending) onDone();
      })}
      className="flex min-h-0 flex-1 flex-col"
    >
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className={cn(PANE_BODY, "mx-auto w-full max-w-3xl gap-5")}>
          <div className="flex items-center justify-between gap-2">
            <h2 className="min-w-0 text-base font-semibold">Edit {task.key}</h2>
            {controls}
          </div>
          {overtaken.length > 0 && (
            <p role="status" className="text-sm text-warning">
              Someone changed the {new Intl.ListFormat("en").format(overtaken)} after you started this edit. Save replaces that with yours.
            </p>
          )}
          <TaskFields form={form} images={images} choices={choices} unassigned="nobody" />
        </div>
      </div>
      <FormBar failure={failure}>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={pending}
          onClick={() => {
            dropDraft(me, draft);
            onDone();
          }}
        >
          {changed ? "Discard" : "Cancel"}
        </Button>
        <Button type="submit" size="sm" disabled={busy}>
          {busy && <Spinner data-icon="inline-start" />}
          {images.uploading ? "Uploading images" : "Save"}
        </Button>
      </FormBar>
    </form>
  );
}

/** Says that an edit was left without saving, and offers to go on with it. */
function KeptEdit({ task, running, onEdit }: { task: TaskRow; running: boolean; onEdit: () => void }) {
  const me = useMe();
  const work = useCanIn("work", task.project);
  if (!useHasDraft(me, editDraft(task)) || !work) return null;
  const held = running || !EDITABLE.includes(task.status);
  return (
    <div role="status" className="flex flex-wrap items-center gap-2 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2.5 text-sm">
      <p className="min-w-40 flex-1">Your changes to this task are not saved.{held && " It can't be edited now."}</p>
      <div className="ms-auto flex gap-2">
        <Button size="sm" variant="ghost" onClick={() => dropDraft(me, editDraft(task))}>
          Discard
        </Button>
        {!held && (
          <Button size="sm" variant="outline" onClick={onEdit}>
            Continue editing
          </Button>
        )}
      </div>
    </div>
  );
}

/** Takes the task off the Board once confirmed, and stops its job when one is going. */
function CancelDialog({ task, running, open, onOpenChange, onCancel }: { task: TaskRow; running: boolean; open: boolean; onOpenChange: (open: boolean) => void; onCancel: () => void }) {
  const { key } = task;
  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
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
              onOpenChange(false);
              onCancel();
            }}
          >
            {running ? "Stop the job" : "Cancel the task"}
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}

/** What can be done with the task now; nothing for a viewer. */
function TaskActions({ task, job, startable, machines, onEdit }: { task: TaskRow; job: JobRow | undefined; startable: boolean; machines: readonly MachineRow[]; onEdit: () => void }) {
  const { pending, run } = useTaskAction();
  const [canceling, setCanceling] = useState(false);
  const work = useCanIn("work", task.project);
  if (!work) return null;
  const { key, status } = task;
  const running = isRunning(job);
  const reopenable = status === "ready" || status === "failed" || status === "canceled" || (status === "done" && job?.stage !== "merged");
  const finishable = !running && FINISHABLE.includes(status);
  const cancelable = status !== "done" && status !== "canceled";
  return (
    <div className="ms-auto flex flex-wrap items-center gap-1.5">
      {startable && <StartButton task={task} machines={machines} size="sm" />}
      {job && (job.stage === "waiting" || job.stage === "failed") && !job.dismissed_at && (
        <Button size="sm" render={<Link href={`/inbox?job=${key}`} />}>
          <InboxIcon data-icon="inline-start" />
          {job.stage === "waiting" ? "Answer in the inbox" : "Retry in the inbox"}
        </Button>
      )}
      {!running && reopenable && (
        <Button size="sm" variant="outline" loading={pending} onClick={() => run(() => backlogTask(task.id))}>
          <UndoIcon data-icon="inline-start" />
          Move to backlog
        </Button>
      )}
      {!running && EDITABLE.includes(status) && (
        <Button size="sm" variant="outline" onClick={onEdit}>
          <PencilIcon data-icon="inline-start" />
          Edit
        </Button>
      )}
      {running && cancelable && (
        <Button size="sm" variant="destructive-outline" loading={pending} onClick={() => setCanceling(true)}>
          <XIcon data-icon="inline-start" />
          Stop
        </Button>
      )}
      {!running && (finishable || cancelable) && (
        <Menu>
          <MenuTrigger render={<Button variant="outline" size="icon-sm" disabled={pending} aria-label="More actions" />}>
            <EllipsisIcon />
          </MenuTrigger>
          <MenuPopup align="end">
            {finishable && (
              <MenuItem onClick={() => run(() => finishTask(task.id))}>
                <CheckIcon />
                Mark as done
              </MenuItem>
            )}
            {cancelable && (
              <MenuItem variant="destructive" onClick={() => setCanceling(true)}>
                <XIcon />
                Cancel task
              </MenuItem>
            )}
          </MenuPopup>
        </Menu>
      )}
      {/* Outside the menu, which unmounts what is in it as it closes. */}
      <CancelDialog task={task} running={running} open={canceling} onOpenChange={setCanceling} onCancel={() => run(() => cancelTask(task.id))} />
    </div>
  );
}

const isRunning = (job: JobRow | undefined) => job !== undefined && job.stage !== "failed" && job.stage !== "merged";

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="text-sm wrap-anywhere">{children}</dd>
    </div>
  );
}

/** What the edited GitHub issue says now, which the task takes only once someone here accepts it. */
function IssueChanged({ task, edit, running }: { task: TaskRow; edit: IssueEdit; running: boolean }) {
  const { pending, run } = useTaskAction();
  const work = useCanIn("work", task.project);
  const held = running || !EDITABLE.includes(task.status);
  return (
    <section aria-label="The GitHub issue changed" className="flex flex-col gap-2 rounded-lg border border-warning/40 bg-warning/10 p-3">
      <h3 className="text-sm font-semibold">The GitHub issue changed</h3>
      <p className="text-sm text-muted-foreground">The task still has the earlier text.{work && !held && " Accept replaces its title and description."}</p>
      {edit.title !== task.title && <p className="text-sm font-medium wrap-anywhere">{edit.title}</p>}
      {edit.description.trim() ? <TaskText text={edit.description} /> : <p className="text-sm text-muted-foreground">No description.</p>}
      {held ? (
        <p className="text-sm text-warning">A run is working from the earlier text. Stop it before accepting the new one.</p>
      ) : (
        work && (
          <Button size="sm" className="w-fit" loading={pending} onClick={() => run(() => acceptIssueEdit(task.id, edit.id))}>
            <CheckIcon data-icon="inline-start" />
            Accept
          </Button>
        )
      )}
    </section>
  );
}

/** What a task is shown against, whichever page it is on. */
type TaskContext = {
  jobRows: readonly JobRow[];
  machineRows: readonly MachineRow[];
  /** The enabled ones the machines report. */
  harnesses: readonly Harness[];
  registry: readonly PanelRepo[];
  people: readonly Person[];
};

type TaskViewProps = TaskContext & {
  task: TaskRow | undefined;
  /** Newest first. */
  comments: readonly TaskCommentRow[];
  editing: boolean;
  onEditing: (editing: boolean) => void;
  /** The jobs page's layout, which the task's run opens in. */
  jobView: JobView;
  /** Full view and close, in the side panel. */
  controls?: ReactNode;
  /** Said above the task's actions. */
  notice?: ReactNode;
};

/** One Board task: what it asks for, who has it, what was said on it, and what can be done with it now. */
function TaskView({ task, comments, editing, onEditing, jobView, controls, notice, jobRows, machineRows, harnesses, registry, people }: TaskViewProps) {
  const manage = useCanIn("manage", task?.project);
  const me = useMe();
  if (!task) {
    return (
      <div className={cn(PANE_BODY, "flex-1")}>
        <div className="flex items-center justify-between gap-2">
          <p className="text-sm text-muted-foreground">This task is no longer on the Board.</p>
          {controls}
        </div>
      </div>
    );
  }
  if (editing) {
    const choices: TaskChoices = { harnesses, repos: registry, machines: machineRows, people: manage || ownsTask(me, task.created_by) ? people : null };
    return <TaskEditor task={task} choices={choices} controls={controls} onDone={() => onEditing(false)} />;
  }
  const job = jobRows.find((j) => j.key === task.key);
  const machine = task.machine_id && (machineRows.find((m) => m.id === task.machine_id)?.name ?? HIDDEN_MACHINE);
  const asked = [...task.overrides.harness, ...task.overrides.runsOn].join(" · ");
  const wrongRepo = repoProblem(task, registry);
  const repo = wrongRepo ? task.overrides.repository.join(", ") : taskRepo(task, registry);
  const problems = task.status === "backlog" ? [...missingToStart(task), ...(wrongRepo ? [wrongRepo] : [])] : [];

  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className={cn(PANE_BODY, "mx-auto w-full max-w-3xl gap-5")}>
        <div className="flex flex-col gap-2.5">
          <div className="flex items-center justify-between gap-2 font-mono text-xs text-faint">
            <span className="min-w-0 truncate">{[task.key, repo].filter(Boolean).join(" · ")}</span>
            {controls}
          </div>
          <h2 className="text-base font-semibold text-pretty wrap-anywhere">{task.title}</h2>
          {notice}
          <KeptEdit task={task} running={isRunning(job)} onEdit={() => onEditing(true)} />
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="outline" className="rounded-md font-normal">
              {task.status === "ready" ? waitingFor(machine) : TASK_LABELS[task.status]}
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
              <Button size="sm" variant="ghost" render={<Link href={jobsHref(jobView, job.session_id)} />}>
                Open run
              </Button>
            )}
            {job?.pr_url && (
              <Button size="sm" variant="ghost" render={<a href={job.pr_url} target="_blank" rel="noreferrer" />}>
                Pull request
                <ExternalLinkIcon data-icon="inline-end" />
              </Button>
            )}
            <TaskActions task={task} job={job} startable={task.status === "backlog" && problems.length === 0} machines={machineRows} onEdit={() => onEditing(true)} />
          </div>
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
        <dl className="grid grid-cols-2 gap-x-4 gap-y-3 border-y py-4">
          <Fact label="Kind of work">{task.kind ? KIND_LABELS[task.kind] : "Not said"}</Fact>
          <Fact label="Assignee">{task.assignee ?? "Nobody"}</Fact>
          <Fact label="Machine">{machine ?? "Any"}</Fact>
          <Fact label="Harness and place">{asked || "Settings default"}</Fact>
          <Fact label="Agents">
            {task.agent_team ? `${task.agent_team.writer.model} writes · ${task.agent_team.reviewer.model} reviews · ${task.agent_team.tester.model} tests` : "One agent"}
          </Fact>
        </dl>
        {task.issue_edit && task.status !== "done" && <IssueChanged task={task} edit={task.issue_edit} running={isRunning(job)} />}
        <section aria-label="Description" className="flex flex-col gap-2">
          <h3 className="text-sm font-semibold">Description</h3>
          {task.description.trim() ? <TaskText text={task.description} /> : <p className="text-sm text-muted-foreground">No description.</p>}
        </section>
        {task.done_when && (
          <section aria-label="Done when" className="flex flex-col gap-2">
            <h3 className="text-sm font-semibold">Done when</h3>
            <TaskText text={task.done_when} />
          </section>
        )}
        <section aria-label="Activity" className="flex flex-col gap-2">
          <h3 className="text-sm font-semibold">Activity</h3>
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
  );
}

/** A task's own feeds; the rest of what it shows comes from the page it is on. */
export type TaskFeeds = { task: Feed<TaskRow>; comments: Feed<TaskCommentRow> };

function useTask(id: string, feeds: TaskFeeds) {
  const { rows, status } = useFeed(feeds.task, `/api/live/tasks/${id}`);
  const { rows: comments } = useFeed(feeds.comments, `/api/live/tasks/${id}/comments`);
  return { task: rows[0], comments, status };
}

/** The task on a page of its own, which its links outside the panel open. */
export function TaskPage({
  id,
  jobs,
  machines,
  registry,
  people,
  ...feeds
}: TaskFeeds & {
  id: string;
  jobs: Feed<JobRow>;
  machines: Feed<MachineRow>;
  registry: readonly PanelRepo[];
  people: readonly Person[];
}) {
  const { task, comments, status } = useTask(id, feeds);
  const { rows: jobRows } = useFeed(jobs, "/api/live/jobs");
  const { rows: machineRows } = useFeed(machines, "/api/live/machines");
  const harnesses = useMemo(() => (reportedHarnesses(machineRows, 0) ?? []).filter((h) => h.enabled), [machineRows]);
  const [editing, setEditing] = useState(false);
  return (
    <>
      <PanelHeader title={task?.key ?? "Task"} />
      <TaskView task={task} comments={comments} editing={editing} onEditing={setEditing} jobView="board" jobRows={jobRows} machineRows={machineRows} harnesses={harnesses} registry={registry} people={people} />
      <PanelFooter status={status} />
    </>
  );
}

/** Where a task just filed went, and the way to file the next one. */
function Added({ status, jobView }: { status: TaskRow["status"]; jobView: JobView }) {
  const text =
    status === "backlog"
      ? "Added to the backlog. No runner touches it until someone presses Start."
      : status === "ready"
        ? "Waiting for a runner. Its run opens here once one picks it up."
        : null;
  if (!text) return null;
  return (
    <div role="status" className="flex flex-wrap items-center gap-2 rounded-lg border border-success/40 bg-success/10 px-3 py-2.5 text-sm">
      <p className="min-w-40 flex-1">{text}</p>
      <NewJobLink view={jobView} variant="outline">
        <PlusIcon data-icon="inline-start" />
        Add another
      </NewJobLink>
    </div>
  );
}

/** The task beside the jobs. Suspends until its feeds arrive, and gives way to its run once there is one. */
export function TaskPane({
  id,
  data,
  runHref,
  added,
  jobView,
  fullView,
  controls,
  ...context
}: TaskContext & {
  id: string;
  data: Promise<TaskFeeds>;
  /** The run now working on the task; null while there is none. */
  runHref: string | null;
  /** It was just filed with New job. */
  added: boolean;
  jobView: JobView;
  fullView: FullView;
  controls: ReactNode;
}) {
  const { task, comments } = useTask(id, use(data));
  const [editing, setEditing] = useState(false);
  const router = useRouter();
  useEffect(() => {
    // Not over a form being filled in; it goes on once that closes.
    if (runHref && !editing) router.replace(runHref, { scroll: false });
  }, [router, runHref, editing]);
  return (
    <aside aria-label="Task details" className={cn("flex min-h-0 min-w-0 flex-col bg-card", !fullView.full && "lg:border-l")}>
      <TaskView
        task={task}
        comments={comments}
        editing={editing}
        onEditing={setEditing}
        jobView={jobView}
        controls={controls}
        notice={added && task && <Added status={task.status} jobView={jobView} />}
        {...context}
      />
    </aside>
  );
}

/** Full view and close, for a detail open in the side panel. */
export function PaneControls({ closeLabel, closeHref, fullView }: { closeLabel: string; closeHref: string; fullView: FullView }) {
  return (
    <span className="flex shrink-0 items-center gap-0.5">
      <FullViewToggle {...fullView} />
      <Button render={<Link href={closeHref} scroll={false} />} variant="ghost" size="icon-sm" aria-label={closeLabel}>
        <XIcon />
      </Button>
    </span>
  );
}
