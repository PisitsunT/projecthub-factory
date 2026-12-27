"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { XIcon } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useEffectEvent, useState, useSyncExternalStore, useTransition, type ReactNode } from "react";
import { useForm } from "react-hook-form";
import { createJob } from "@/app/actions/new-job";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { toastManager } from "@/components/ui/toast";
import { newJobSchema, type NewJob } from "@/lib/new-job-schema";
import { missingToStart } from "@/lib/task-kinds";
import { useMe } from "./access";
import { dropDraft, keepDraft, readDraft, useHasDraft } from "./drafts";
import { leaveOnEscape } from "./full-view";
import { newJobHref, type JobView } from "./job-view";
import { PANE_BODY } from "./list-page";
import { TaskFields, useTaskImages, type TaskChoices } from "./task-fields";

const blank = (): NewJob => ({ title: "", description: "", requestId: crypto.randomUUID() });

/** Read from the address, since filing can finish after the page has moved on. */
const formIsOpen = () => window.location.pathname === "/" && new URLSearchParams(window.location.search).get("new") === "1";

const DRAFT = "new-job";

/** The request of the draft that was filed last. Outside the page, which can be left and come back to while it files. */
let filed: string | null = null;
const filedListeners = new Set<() => void>();
const onFiledChange = (notify: () => void) => {
  filedListeners.add(notify);
  return () => {
    filedListeners.delete(notify);
  };
};
function markFiled(requestId: string) {
  filed = requestId;
  filedListeners.forEach((l) => l());
}

/**
 * The New job draft. Held by the page and kept in the tab (drafts.ts), so what was typed is still there
 * after the form closes, another job opens, or the page is left or reloaded; it goes once it is filed or
 * discarded. `tasks` are the ones on the Board. `onFiled` runs only while the form is still open.
 */
export function useNewJob(open: boolean, tasks: readonly { id: string }[], onFiled: (key: string, job: NewJob) => void) {
  const me = useMe();
  const form = useForm<NewJob>({ resolver: zodResolver(newJobSchema), defaultValues: blank() });
  const images = useTaskImages(form);
  const [failure, setFailure] = useState<string | null>(null);
  // Not a transition: closing the form must not wait for the filing.
  const [filing, setFiling] = useState(false);
  const [opening, startOpening] = useTransition();
  const lastFiled = useSyncExternalStore(onFiledChange, () => filed, () => null);
  const changed = useHasDraft(me, DRAFT);

  const restore = useEffectEvent(() => {
    const kept = readDraft<NewJob>(me, DRAFT);
    if (!kept) return;
    // Filed just before the page went away. Filing it again would answer with that task and lose what is typed since.
    if (kept.requestId === filed || tasks.some((t) => t.id === kept.requestId)) return dropDraft(me, DRAFT);
    form.reset(kept);
    images.restore(kept.description);
  });
  // After hydration, since the server doesn't know the draft.
  useEffect(() => {
    restore();
    return form.subscribe({
      formState: { values: true },
      callback: ({ values }) => {
        const { title, description, doneWhen, requestId } = values;
        if (requestId !== filed && (title.trim() || description.trim() || doneWhen?.trim())) keepDraft(me, DRAFT, "New job", values);
        else dropDraft(me, DRAFT);
      },
    });
  }, [me, form]);

  // After the form is gone, so it never shows empty while the new task opens.
  useEffect(() => {
    if (open || lastFiled === null || form.getValues("requestId") !== lastFiled) return;
    form.reset(blank());
    images.clear();
  }, [open, lastFiled, form, images]);

  const discard = () => {
    form.reset(blank());
    images.clear();
    setFailure(null);
  };

  const submit = (backlog: boolean) =>
    form.handleSubmit(async (values) => {
      const missing = backlog ? [] : missingToStart({ ...values, done_when: values.doneWhen });
      setFailure(missing.length > 0 ? `${missing.join(" ")} Or add it to the backlog for now.` : null);
      if (missing.length > 0) return;
      setFiling(true);
      const outcome = await createJob({ ...values, ...(backlog && { backlog }) }).catch((e: unknown) => ({ ok: false as const, message: e instanceof Error ? e.message : String(e) }));
      setFiling(false);
      if (!outcome.ok) return setFailure(outcome.message);
      markFiled(values.requestId);
      dropDraft(me, DRAFT);
      if (formIsOpen()) startOpening(() => onFiled(outcome.identifier, values));
      else toastManager.add({ type: "success", title: `${outcome.identifier} is ${backlog || outcome.missing ? "in the backlog" : "waiting for a runner"}` });
    });

  return { form, images, failure, submit, changed, discard, busy: filing || opening || images.uploading };
}

/** Opens the New job form beside the jobs. */
export function NewJobLink({ view, variant, children }: { view: JobView; variant?: "outline"; children: ReactNode }) {
  const href = newJobHref(view);
  return (
    <Button
      size="sm"
      variant={variant}
      render={
        <Link
          href={href}
          scroll={false}
          onNavigate={(event) => {
            // The form needs nothing from the server, so it opens without asking it.
            event.preventDefault();
            if (!formIsOpen()) window.history.pushState(null, "", href);
          }}
        />
      }
    >
      {children}
    </Button>
  );
}

/** Writes a task on the Board: started right away, or kept in the backlog until someone starts it. */
export function NewJobPane({ job, choices, closeHref }: { job: ReturnType<typeof useNewJob>; choices: TaskChoices; closeHref: string }) {
  const router = useRouter();
  const { form, images, failure, submit, changed, discard, busy } = job;
  return (
    <aside aria-label="New job" className="flex min-h-0 min-w-0 flex-col bg-card lg:border-l">
      <form onSubmit={submit(false)} onKeyDown={leaveOnEscape(() => router.push(closeHref, { scroll: false }))} className="flex min-h-0 flex-1 flex-col">
        <div className="min-h-0 flex-1 overflow-y-auto">
          <div className="flex items-start gap-2 px-4.5 pt-4 pb-2">
            <div className="min-w-0 flex-1">
              <h2 className="text-base font-semibold">New job</h2>
              <p className="text-sm text-muted-foreground">Writes a task on the Board. Questions the agent asks come to the inbox.</p>
            </div>
            <Button render={<Link href={closeHref} scroll={false} />} variant="ghost" size="icon-sm" aria-label="Close New job">
              <XIcon />
            </Button>
          </div>
          <div className={`${PANE_BODY} gap-5`}>
            <TaskFields form={form} images={images} choices={choices} unassigned="me" />
          </div>
        </div>
        <FormBar failure={failure}>
          {changed ? (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={() => {
                discard();
                router.push(closeHref, { scroll: false });
              }}
            >
              Discard
            </Button>
          ) : (
            <Button size="sm" variant="ghost" render={<Link href={closeHref} scroll={false} />}>
              Cancel
            </Button>
          )}
          <Button type="button" size="sm" variant="outline" disabled={busy} onClick={submit(true)}>
            Add to backlog
          </Button>
          <Button type="submit" size="sm" disabled={busy}>
            {busy && <Spinner data-icon="inline-start" />}
            {images.uploading ? "Uploading images" : "Start now"}
          </Button>
        </FormBar>
      </form>
    </aside>
  );
}

/** What a task's form can do, always in sight under its fields. */
export function FormBar({ failure, children }: { failure: string | null; children: ReactNode }) {
  return (
    <div data-bottom-bar className="flex shrink-0 flex-col gap-2 border-t bg-card px-4.5 py-3">
      {failure && (
        <p role="alert" className="text-sm text-destructive">
          {failure}
        </p>
      )}
      <div className="flex flex-wrap justify-end gap-2">{children}</div>
    </div>
  );
}
