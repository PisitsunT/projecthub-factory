"use client";

import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "@/components/ui/select";
import { EXECUTIONS } from "@/lib/execution";
import type { Harness } from "@/lib/harness";
import { RUNS_ON_LABELS } from "@/lib/ticket-overrides";

// The choices of a harness and a place that a repository's forms and Settings share.

/** The item that leaves a choice to what is under it. */
export const TEAM = "team-default";
export type Item = { value: string; label: string };

export function Pick({ id, label, items, value, onChange, disabled, hint }: { id: string; label: string; items: readonly Item[]; value: string; onChange: (value: string) => void; disabled?: boolean; hint?: string }) {
  return (
    <Field>
      <FieldLabel htmlFor={id}>{label}</FieldLabel>
      <Select items={items} value={value} onValueChange={(next) => next !== null && onChange(next)} disabled={disabled}>
        <SelectTrigger id={id} className="w-full">
          <SelectValue />
        </SelectTrigger>
        <SelectPopup>
          {items.map((item) => (
            <SelectItem key={item.value} value={item.value}>
              {item.label}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
      {hint && <FieldDescription>{hint}</FieldDescription>}
    </Field>
  );
}

/** The harnesses to pick from; one chosen before that no machine reports now stays, so saving keeps it. */
export const harnessItems = (harnesses: readonly Harness[], chosen: string | null | undefined, unset: string): Item[] => [
  { value: TEAM, label: unset },
  ...harnesses.map((h) => ({ value: h.id, label: h.name })),
  ...(chosen && !harnesses.some((h) => h.id === chosen) ? [{ value: chosen, label: `${chosen} (not reported now)` }] : []),
];
export const runsOnItems = (unset: string): Item[] => [{ value: TEAM, label: unset }, ...EXECUTIONS.map((e) => ({ value: e, label: RUNS_ON_LABELS[e] }))];
export const orNull = <T extends string>(value: T | typeof TEAM) => (value === TEAM ? null : (value as T));

/** The edits less what was sent, so one made while it was being saved stays. */
export const less = <T extends object>(edits: Partial<T>, sent: T): Partial<T> => Object.fromEntries(Object.entries(edits).filter(([key, value]) => value !== sent[key as keyof T])) as Partial<T>;

export const Failure = ({ message }: { message: string | null }) =>
  message && (
    <p role="alert" className="text-sm text-destructive">
      {message}
    </p>
  );
