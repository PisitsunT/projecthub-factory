"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { PlusIcon } from "lucide-react";
import Link from "next/link";
import { useState, useTransition } from "react";
import { useForm } from "react-hook-form";
import { createJob } from "@/app/actions/new-job";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Spinner } from "@/components/ui/spinner";
import { newJobSchema, type NewJob } from "@/lib/new-job-schema";
import { missingToStart } from "@/lib/task-kinds";
import { taskPath } from "@/lib/tasks";
import { TaskFields, useTaskImages, type TaskChoices } from "./task-fields";

const blank = (): NewJob => ({ title: "", description: "", requestId: crypto.randomUUID() });

/** Writes a task on the Board: started right away, or kept in the backlog until someone starts it. */
export function NewJobButton({ choices }: { choices: TaskChoices }) {
  const [open, setOpen] = useState(false);
  const [created, setCreated] = useState<{ key: string; backlog: boolean } | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  const form = useForm<NewJob>({ resolver: zodResolver(newJobSchema), defaultValues: blank() });
  const images = useTaskImages(form);
  const busy = pending || images.uploading;

  const reset = () => {
    form.reset(blank());
    setCreated(null);
    setFailure(null);
    images.clear();
  };

  const submit = (backlog: boolean) =>
    form.handleSubmit((values) => {
      const missing = backlog ? [] : missingToStart({ ...values, done_when: values.doneWhen });
      setFailure(missing.length > 0 ? `${missing.join(" ")} Or add it to the backlog for now.` : null);
      if (missing.length > 0) return;
      startTransition(async () => {
        const outcome = await createJob({ ...values, ...(backlog && { backlog }) });
        if (outcome.ok) setCreated({ key: outcome.identifier, backlog: backlog || outcome.missing !== undefined });
        else setFailure(outcome.message);
      });
    });

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (pending) return;
        setOpen(next);
        if (next) reset();
      }}
    >
      <DialogTrigger render={<Button size="sm" />}>
        <PlusIcon data-icon="inline-start" />
        <span className="max-sm:sr-only">New job</span>
      </DialogTrigger>
      <DialogPopup className="sm:max-w-lg">
        {created ? (
          <>
            <DialogHeader>
              <DialogTitle>
                {created.key} is {created.backlog ? "in the backlog" : "waiting for a runner"}
              </DialogTitle>
              <DialogDescription>
                {created.backlog ? "No runner touches it until someone presses Start." : "A runner with room picks it up, and it moves to Queued."}
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button variant="outline" render={<Link href={taskPath(created.key)} />}>
                Open task
              </Button>
              <Button onClick={reset}>Add another</Button>
            </DialogFooter>
          </>
        ) : (
          <>
            <DialogHeader>
              <DialogTitle>New job</DialogTitle>
              <DialogDescription>Writes a task on the Board. Questions the agent asks come to the inbox.</DialogDescription>
            </DialogHeader>
            <form onSubmit={submit(false)} className="contents">
              <DialogPanel className="flex flex-col gap-5">
                <TaskFields form={form} images={images} choices={choices} unassigned="me" />
                {failure && (
                  <p role="alert" className="text-sm text-destructive">
                    {failure}
                  </p>
                )}
              </DialogPanel>
              <DialogFooter>
                <DialogClose disabled={pending} render={<Button variant="ghost" />}>
                  Cancel
                </DialogClose>
                <Button type="button" variant="outline" disabled={busy} onClick={submit(true)}>
                  Add to backlog
                </Button>
                <Button type="submit" disabled={busy}>
                  {busy && <Spinner data-icon="inline-start" />}
                  {images.uploading ? "Uploading images" : "Start now"}
                </Button>
              </DialogFooter>
            </form>
          </>
        )}
      </DialogPopup>
    </Dialog>
  );
}
