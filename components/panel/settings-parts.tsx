"use client";

import { CheckIcon, TriangleAlertIcon, XIcon } from "lucide-react";
import { useState, type ReactNode } from "react";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { cn } from "@/lib/utils";
import { less } from "./pick";
import { useAfterHydration } from "./time";

// What the sections of the Settings page are made of.

export const LINK = "underline underline-offset-2";

export function When({ date }: { date: Date }) {
  const text = useAfterHydration(() => date.toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" }), "");
  return <time dateTime={date.toISOString()}>{text}</time>;
}

export const Cmd = ({ children }: { children: string }) => <code className="rounded bg-muted px-1 py-0.5 font-mono text-xs break-words">{children}</code>;

export function Heading({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div>
      <h2 className="text-base font-semibold">{title}</h2>
      <p className="text-sm text-pretty text-muted-foreground">{children}</p>
    </div>
  );
}

export const Rows = ({ children }: { children: ReactNode }) => <div className="divide-y border-y">{children}</div>;

const ROW = "flex w-full flex-row items-center gap-x-5 gap-y-2 py-3";

/** One setting: its name on the left, its control on the right, or under it on a narrow screen. A `toggle` always stays beside it. */
export function Row({ id, label, hint, toggle, children }: { id: string; label: string; hint?: string; toggle?: boolean; children: ReactNode }) {
  return (
    <Field className={cn(ROW, !toggle && "max-sm:flex-col max-sm:items-stretch")}>
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <FieldLabel htmlFor={id}>{label}</FieldLabel>
        {hint && <FieldDescription className="text-sm text-pretty">{hint}</FieldDescription>}
      </div>
      <div className={cn("flex shrink-0", !toggle && "sm:w-72")}>{children}</div>
    </Field>
  );
}

/** A row that isn't one labelled control. */
export function PlainRow({ title, hint, children }: { title: ReactNode; hint?: ReactNode; children?: ReactNode }) {
  return (
    <div className={cn(ROW, "flex-wrap")}>
      <div className="flex min-w-0 flex-1 basis-56 flex-col gap-1 text-sm">
        <div className="font-medium">{title}</div>
        {hint && <div className="text-pretty text-muted-foreground">{hint}</div>}
      </div>
      {children}
    </div>
  );
}

export const Note = ({ children }: { children: ReactNode }) => (
  <div role="note" className="flex gap-2 text-sm text-pretty text-warning">
    <TriangleAlertIcon className="mt-0.5 size-4 shrink-0" />
    <p>{children}</p>
  </div>
);

export type Tone = "ok" | "warn" | "missing";

export const TONE_ICON: Record<Tone, ReactNode> = {
  ok: <CheckIcon role="img" aria-label="Ready" className="mt-0.5 size-4 shrink-0 text-success" />,
  warn: <TriangleAlertIcon role="img" aria-label="Warning" className="mt-0.5 size-4 shrink-0 text-warning" />,
  missing: <XIcon role="img" aria-label="Missing" className="mt-0.5 size-4 shrink-0 text-destructive" />,
};

/** A section's saved values with the viewer's edits over them. `shows` says which edits are on screen: the others are neither counted nor saved. */
export function useEdits<T extends object>(saved: T, shows: (key: keyof T, values: T) => boolean = () => true) {
  const [edits, setEdits] = useState<Partial<T>>({});
  const values = { ...saved, ...edits };
  const changed = (Object.keys(edits) as (keyof T)[]).filter((key) => edits[key] !== saved[key] && shows(key, values));
  return {
    values,
    changes: changed.length,
    /** What Save writes. */
    toSave: { ...saved, ...Object.fromEntries(changed.map((key) => [key, edits[key]])) } as T,
    set: (edit: Partial<T>) => setEdits((now) => ({ ...now, ...edit })),
    discard: () => setEdits({}),
    settle: (sent: T) => setEdits((now) => less(now, sent)),
  };
}
