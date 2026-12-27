"use client";

import { ImagePlusIcon, XIcon } from "lucide-react";
import { useRef, useState, type ClipboardEvent, type DragEvent, type ReactNode } from "react";
import { Controller, useWatch, type UseFormReturn } from "react-hook-form";
import { Button } from "@/components/ui/button";
import { Field, FieldDescription, FieldError, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import type { RepoSettingsRow } from "@/db/schema";
import { defaultTeam, ROLE_LABELS, TEAM_ROLES, type AgentTeam, type TeamRole } from "@/lib/agent-team";
import { EXECUTIONS, executionSchema } from "@/lib/execution";
import type { Harness } from "@/lib/harness";
import type { HarnessChoice } from "@/lib/settings";
import { machineChoices, type PickableMachine } from "@/lib/machine-choices";
import { assigneeChoices, type Person } from "@/lib/people";
import { displayName } from "@/lib/repo-name";
import { KIND_HINTS, KIND_LABELS, needsDoneWhen, TASK_KINDS } from "@/lib/task-kinds";
import { taskImages } from "@/lib/tasks";
import { RUNS_ON_LABELS } from "@/lib/ticket-overrides";
import { cn } from "@/lib/utils";
import { JOB_IMAGE_TYPES, MAX_JOB_IMAGE_BYTES, type ImageUploadOutcome, type NewJob } from "@/lib/new-job-schema";
import { useMe } from "./access";
import { HIDDEN_MACHINE } from "./cards";
import { machineNote } from "./task-card";
import { useNow } from "./time";

const CLOCK_TICK_MS = 30_000;

/** What a task's form offers to pick from. */
export type TaskChoices = {
  harnesses: readonly Harness[];
  repos: readonly (Pick<RepoSettingsRow, "repo" | "display_name" | "enabled" | "is_default" | "project_id"> & { hidden?: boolean })[];
  machines: readonly PickableMachine[];
  /** Whom the viewer can give a task to; null when they may not change who has it. */
  people: readonly Person[] | null;
};

type TaskForm = UseFormReturn<NewJob>;

type JobImage = { id: string; name: string; preview: string } & (
  | { status: "uploading" }
  | { status: "done"; markdown: string }
  | { status: "failed"; message: string }
);

const imagesIn = (files: Iterable<File>) => [...files].filter((f) => f.type.startsWith("image/"));

async function uploadImage(file: File): Promise<ImageUploadOutcome> {
  if (!(JOB_IMAGE_TYPES as readonly string[]).includes(file.type)) return { ok: false, status: 400, message: "Only PNG, JPEG, WebP and GIF images." };
  if (file.size > MAX_JOB_IMAGE_BYTES) return { ok: false, status: 413, message: "Larger than 4 MB." };
  const body = new FormData();
  body.set("image", file);
  const res = await fetch("/api/jobs/images", { method: "POST", body }).catch(() => null);
  if (!res) return { ok: false, status: 502, message: "The upload did not reach the panel." };
  return (await res.json().catch(() => ({ ok: false, status: 502, message: `The panel answered ${res.status}.` }))) as ImageUploadOutcome;
}

/** The images added to a form's description. Each is stored as it is added, and its markdown joins the description. */
export function useTaskImages(form: TaskForm) {
  const [images, setImages] = useState<JobImage[]>([]);
  const add = (files: File[]) => {
    const draft = form.getValues("requestId");
    for (const file of files) {
      const id = crypto.randomUUID();
      setImages((current) => [...current, { id, name: file.name, preview: URL.createObjectURL(file), status: "uploading" }]);
      void uploadImage(file).then((outcome) => {
        // The form was filed or cleared while this uploaded; the image belongs to a draft that is gone.
        if (form.getValues("requestId") !== draft) return;
        if (outcome.ok) {
          const description = form.getValues("description").trimEnd();
          form.setValue("description", description ? `${description}\n\n${outcome.markdown}` : outcome.markdown, { shouldValidate: true });
        }
        setImages((current) =>
          current.map((image) =>
            image.id !== id ? image : outcome.ok ? { ...image, status: "done", markdown: outcome.markdown } : { ...image, status: "failed", message: outcome.message },
          ),
        );
      });
    }
  };
  const remove = (image: JobImage) => {
    if (image.status === "done") {
      const description = form.getValues("description").replace(image.markdown, "").replace(/\n{3,}/g, "\n\n").trim();
      form.setValue("description", description, { shouldValidate: true });
    }
    URL.revokeObjectURL(image.preview);
    setImages((current) => current.filter((i) => i.id !== image.id));
  };
  const clear = () =>
    setImages((current) => {
      for (const image of current) URL.revokeObjectURL(image.preview);
      return [];
    });
  /** Shows the images a kept draft already names, which were stored as they were added. */
  const restore = (description: string) =>
    setImages([...description.matchAll(taskImages())].map(([markdown, name = "", preview = ""]) => ({ id: crypto.randomUUID(), name, preview, status: "done", markdown })));
  return { images, uploading: images.some((i) => i.status === "uploading"), add, remove, clear, restore };
}

/** The item that leaves a field out of the draft, so the default its label names applies. */
const UNSET = "unset";
type Item = { value: string; label: string; detail?: string };

function Choice({
  id,
  label,
  items,
  value,
  onChange,
  placeholder,
  description,
  disabled,
}: {
  id: string;
  label: string;
  items: readonly Item[];
  value: string | null;
  onChange: (value: string | undefined) => void;
  placeholder?: string;
  description?: ReactNode;
  disabled?: boolean;
}) {
  return (
    <Field>
      <FieldLabel htmlFor={id}>{label}</FieldLabel>
      <Select items={items} value={value} disabled={disabled} onValueChange={(v) => onChange(v === null || v === UNSET ? undefined : v)}>
        <SelectTrigger id={id} className="w-full">
          <SelectValue placeholder={placeholder} />
        </SelectTrigger>
        <SelectPopup>
          {items.map((item) => (
            <SelectItem key={item.value} value={item.value}>
              {item.label}
              {item.detail && <span className="ms-2 font-mono text-xs text-muted-foreground">{item.detail}</span>}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
      {description && <FieldDescription>{description}</FieldDescription>}
    </Field>
  );
}

const teamItems: readonly Item[] = [{ value: UNSET, label: "One agent" }, { value: "team", label: "Writer, reviewer and tester" }];

const modelValue = ({ provider, model }: HarnessChoice) => JSON.stringify([provider, model]);

/** One agent, or which harness and model writes, reviews and tests. */
function AgentFields({ team, harnesses, onChange }: { team: AgentTeam | undefined; harnesses: readonly Harness[]; onChange: (team: AgentTeam | undefined) => void }) {
  const offering = harnesses.filter((h) => h.enabled && h.models.length > 0);
  const models = offering.flatMap((h) => h.models.map((m) => ({ value: modelValue({ provider: h.id, model: m.slug }), label: m.name, ...(offering.length > 1 && { detail: h.name }) })));
  const pick = (role: TeamRole, value: string | undefined) => {
    if (!team || !value) return;
    const [provider, model] = JSON.parse(value) as [string, string];
    onChange({ ...team, [role]: { provider, model } });
  };
  return (
    <>
      <Choice
        id="new-job-agents"
        label="Agents"
        items={teamItems}
        value={team ? "team" : UNSET}
        onChange={(v) => onChange(v ? (team ?? defaultTeam(harnesses) ?? undefined) : undefined)}
        // A team the task already has can still be taken off.
        disabled={!team && offering.length === 0}
        description={
          team
            ? "The writer hands its commit to the reviewer, then to the tester. Either can send it back."
            : offering.length === 0
              ? "No machine reports a model yet."
              : undefined
        }
      />
      {team &&
        TEAM_ROLES.map((role) => {
          const value = modelValue(team[role]);
          // One the task already names stays in the list, or saving would show another.
          const items = models.some((m) => m.value === value) ? models : [...models, { value, label: team[role].model, detail: team[role].provider }];
          return <Choice key={role} id={`new-job-${role}`} label={ROLE_LABELS[role]} items={items} value={value} onChange={(v) => pick(role, v)} />;
        })}
    </>
  );
}

const kindItems: readonly Item[] = TASK_KINDS.map((k) => ({ value: k, label: KIND_LABELS[k] }));
const runsOnItems: readonly Item[] = [{ value: UNSET, label: "Settings default" }, ...EXECUTIONS.map((e) => ({ value: e, label: RUNS_ON_LABELS[e] }))];

/** The fields New job and Edit share. `unassigned` is who has the task when the assignee is left out. */
export function TaskFields({
  form,
  images: { images, add, remove },
  choices: { harnesses, repos, machines, people },
  unassigned,
}: {
  form: TaskForm;
  images: ReturnType<typeof useTaskImages>;
  choices: TaskChoices;
  unassigned: "me" | "nobody";
}) {
  const [dragging, setDragging] = useState(false);
  const kind = useWatch({ control: form.control, name: "kind" });
  const picker = useRef<HTMLInputElement>(null);
  const picked = useWatch({ control: form.control, name: "repo" });
  // A repo they hid still shows on a task that already goes to it.
  const repoItems = repos.filter((r) => r.enabled && (!r.hidden || r.repo === picked)).map((r) => ({ value: r.repo, label: displayName(r), detail: r.repo }));
  const defaultRepo = repos.find((r) => r.is_default)?.repo ?? null;
  const project = repos.find((r) => r.repo === (picked ?? defaultRepo))?.project_id ?? null;
  const harnessItems = [{ value: UNSET, label: "Settings default" }, ...harnesses.map((h) => ({ value: h.id, label: h.name }))];
  const me = useMe();
  const now = useNow(CLOCK_TICK_MS);
  const assignee = useWatch({ control: form.control, name: "assignee" });
  const pinned = useWatch({ control: form.control, name: "machineId" });
  // Not a Controller: its value falls back to the one it mounted with once the team is taken off.
  const team = useWatch({ control: form.control, name: "agentTeam" });
  // The machines follow from who has the task, so there is none to pick while nobody has.
  const unheld = !assignee && unassigned === "nobody";
  const { any, options } = machineChoices(machines, me, assignee ?? null, project);
  const machineItems: Item[] = unheld
    ? [{ value: UNSET, label: "Pick an assignee first" }]
    : [{ value: UNSET, label: any }, ...options.map((o) => ({ value: o.id, label: o.name, detail: machineNote(o, now) }))];
  // One the task already names stays in the list, or saving would show another.
  if (pinned && !unheld && !options.some((o) => o.id === pinned)) machineItems.push({ value: pinned, label: machines.find((m) => m.id === pinned)?.name ?? HIDDEN_MACHINE });
  const { items: assignees, hint } = assigneeChoices(people, project, me, assignee ?? null, unassigned);
  const peopleItems = assignees.map(({ email, label }) => ({ value: email ?? UNSET, label }));
  /** Another assignee has other machines, so the one picked stays only when they can use it too. */
  const assign = (next: string | undefined) => {
    if (next === assignee) return;
    form.setValue("assignee", next, { shouldDirty: true });
    const theirs = next || unassigned === "me" ? machineChoices(machines, me, next ?? null, project).options : [];
    if (!theirs.some((o) => o.id === pinned)) form.setValue("machineId", undefined, { shouldDirty: true });
  };

  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = imagesIn(event.clipboardData.files);
    if (files.length === 0) return;
    event.preventDefault();
    add(files);
  };
  const onDrop = (event: DragEvent<HTMLElement>) => {
    setDragging(false);
    const files = imagesIn(event.dataTransfer.files);
    if (files.length === 0) return;
    event.preventDefault();
    add(files);
  };

  return (
    <>
      <Controller
        name="title"
        control={form.control}
        render={({ field, fieldState }) => (
          <Field invalid={fieldState.invalid}>
            <FieldLabel htmlFor="new-job-title">Title</FieldLabel>
            <Input {...field} id="new-job-title" aria-invalid={fieldState.invalid} placeholder="Show the item count on the weight sort button" autoFocus />
            {fieldState.error && <FieldError match>{fieldState.error.message}</FieldError>}
          </Field>
        )}
      />
      <Controller
        name="description"
        control={form.control}
        render={({ field, fieldState }) => (
          <Field invalid={fieldState.invalid}>
            <FieldLabel htmlFor="new-job-description">Description</FieldLabel>
            <Textarea
              {...field}
              id="new-job-description"
              aria-invalid={fieldState.invalid}
              rows={6}
              placeholder="What should change, and how will you know it works?"
              className={cn(dragging && "border-primary ring-1 ring-primary")}
              onPaste={onPaste}
              onDragOver={(event) => {
                if (!event.dataTransfer.types.includes("Files")) return;
                event.preventDefault();
                setDragging(true);
              }}
              onDragLeave={() => setDragging(false)}
              onDrop={onDrop}
            />
            <FieldDescription>The agent reads this as the spec. Markdown works; paste or drop screenshots in.</FieldDescription>
            {fieldState.error && <FieldError match>{fieldState.error.message}</FieldError>}
          </Field>
        )}
      />
      <Controller
        name="kind"
        control={form.control}
        render={({ field }) => (
          <Choice
            id="new-job-kind"
            label="Kind of work"
            items={kindItems}
            value={field.value ?? null}
            onChange={field.onChange}
            placeholder="Pick a kind"
            description={field.value ? KIND_HINTS[field.value] : "The agent follows this kind's playbook. Needed to start."}
          />
        )}
      />
      <Controller
        name="doneWhen"
        control={form.control}
        render={({ field, fieldState }) => (
          <Field invalid={fieldState.invalid}>
            <FieldLabel htmlFor="new-job-done-when">Done when</FieldLabel>
            <Textarea {...field} value={field.value ?? ""} id="new-job-done-when" aria-invalid={fieldState.invalid} rows={3} placeholder={"The button shows the count\nAn empty list shows 0"} />
            <FieldDescription>
              {needsDoneWhen(kind)
                ? "What someone can check to see that it works. Needed to start, here or under a heading such as Done when in the description."
                : "What someone can check to see that it works."}
            </FieldDescription>
            {fieldState.error && <FieldError match>{fieldState.error.message}</FieldError>}
          </Field>
        )}
      />
      {repoItems.length > 0 && (
        <Controller
          name="repo"
          control={form.control}
          render={({ field }) => (
            <Choice id="new-job-repo" label="Repository" items={repoItems} value={field.value ?? defaultRepo} onChange={field.onChange} placeholder="Pick a repository" />
          )}
        />
      )}
      <div className="grid grid-cols-2 gap-4">
        <Controller
          name="provider"
          control={form.control}
          render={({ field }) => (
            <Choice
              id="new-job-harness"
              label="Harness"
              items={harnessItems}
              value={field.value ?? UNSET}
              onChange={field.onChange}
              disabled={Boolean(team)}
              description={team ? "The writer's harness applies." : undefined}
            />
          )}
        />
        <Controller
          name="execution"
          control={form.control}
          render={({ field }) => (
            <Choice id="new-job-runs-on" label="Runs on" items={runsOnItems} value={field.value ?? UNSET} onChange={(v) => field.onChange(v && executionSchema.parse(v))} />
          )}
        />
        <Controller
          name="assignee"
          control={form.control}
          render={({ field }) => (
            <Choice id="new-job-assignee" label="Assignee" items={peopleItems} value={field.value ?? UNSET} onChange={assign} description={hint} disabled={people === null} />
          )}
        />
        <Controller
          name="machineId"
          control={form.control}
          render={({ field }) => (
            <Choice
              id="new-job-machine"
              label="Machine"
              items={machineItems}
              value={unheld ? UNSET : (field.value ?? UNSET)}
              onChange={field.onChange}
              disabled={unheld}
              description={
                unheld
                  ? undefined
                  : field.value
                    ? "Waits for this machine, also while it is off."
                    : assignee && assignee !== me
                      ? "They pick one of their own with Edit or Start."
                      : undefined
              }
            />
          )}
        />
      </div>
      <AgentFields team={team} harnesses={harnesses} onChange={(next) => form.setValue("agentTeam", next, { shouldDirty: true })} />
      <div className="flex flex-wrap items-start gap-2">
        {images.map((image) => (
          <div key={image.id} className="flex flex-col gap-1">
            <div className={cn("relative size-16 overflow-hidden rounded-md border", image.status === "failed" && "border-destructive")}>
              {/* A local preview of a file just picked; next/image has nothing to optimize here. */}
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={image.preview} alt={image.name} className={cn("size-full object-cover", image.status === "uploading" && "opacity-50")} />
              {image.status === "uploading" && <Spinner className="absolute inset-0 m-auto" />}
              {image.status !== "uploading" && (
                <Button
                  type="button"
                  size="icon-xs"
                  variant="secondary"
                  className="absolute top-0.5 right-0.5"
                  aria-label={`Remove ${image.name}`}
                  onClick={() => remove(image)}
                >
                  <XIcon />
                </Button>
              )}
            </div>
            {image.status === "failed" && <span className="max-w-16 text-xs text-destructive">{image.message}</span>}
          </div>
        ))}
        <Button type="button" variant="outline" size="sm" onClick={() => picker.current?.click()}>
          <ImagePlusIcon data-icon="inline-start" />
          Add image
        </Button>
        <input
          ref={picker}
          type="file"
          accept={JOB_IMAGE_TYPES.join(",")}
          multiple
          hidden
          onChange={(event) => {
            add(imagesIn(event.target.files ?? []));
            event.target.value = "";
          }}
        />
      </div>
    </>
  );
}
