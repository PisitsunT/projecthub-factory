"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { saveMyDefaultRepository, saveMyRepository, saveMySettings } from "@/app/actions/personal";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardFooter } from "@/components/ui/card";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { Switch } from "@/components/ui/switch";
import type { PersonRepoRow, PersonSettingsRow, RepoSettingsRow } from "@/db/schema";
import { EXECUTIONS, type Execution } from "@/lib/execution";
import type { Harness } from "@/lib/harness";
import type { SettingsOutcome } from "@/lib/settings";
import { RUNS_ON_LABELS } from "@/lib/ticket-overrides";
import { SettingsSection } from "./settings-section";

// What a person sets for their own jobs; see lib/person-settings.ts for how it combines with the team's.

/** The item that leaves a choice to what is under it. */
const TEAM = "team-default";
type Item = { value: string; label: string };

function Pick({ id, label, items, value, onChange, disabled, hint }: { id: string; label: string; items: readonly Item[]; value: string; onChange: (value: string) => void; disabled?: boolean; hint?: string }) {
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
const harnessItems = (harnesses: readonly Harness[], chosen: string | null | undefined, unset: string): Item[] => [
  { value: TEAM, label: unset },
  ...harnesses.map((h) => ({ value: h.id, label: h.name })),
  ...(chosen && !harnesses.some((h) => h.id === chosen) ? [{ value: chosen, label: `${chosen} (not reported now)` }] : []),
];
const runsOnItems = (unset: string): Item[] => [{ value: TEAM, label: unset }, ...EXECUTIONS.map((e) => ({ value: e, label: RUNS_ON_LABELS[e] }))];
const orNull = <T extends string>(value: T | typeof TEAM) => (value === TEAM ? null : (value as T));

function useSave() {
  const router = useRouter();
  const [failure, setFailure] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [pending, startTransition] = useTransition();
  const run = (send: () => Promise<SettingsOutcome>) => {
    setFailure(null);
    setSaved(false);
    startTransition(async () => {
      const outcome = await send().catch((e: unknown) => ({ ok: false as const, message: e instanceof Error ? e.message : String(e) }));
      if (!outcome.ok) return setFailure(outcome.message);
      setSaved(true);
      router.refresh();
    });
  };
  return { failure, saved: saved && !pending, pending, run };
}

const Failure = ({ message }: { message: string | null }) =>
  message && (
    <p role="alert" className="text-sm text-destructive">
      {message}
    </p>
  );

/** The harness, model and place this person's own jobs start on. */
export function MySettings({ mine, harnesses }: { mine: PersonSettingsRow | null; harnesses: readonly Harness[] }) {
  const [provider, setProvider] = useState(mine?.provider ?? TEAM);
  const [model, setModel] = useState(mine?.model ?? "");
  const [execution, setExecution] = useState<Execution | typeof TEAM>(mine?.execution ?? TEAM);
  const { failure, saved, pending, run } = useSave();
  const harness = harnesses.find((h) => h.id === provider);
  const models = harness?.models.map((m) => ({ value: m.slug, label: m.name })) ?? [];
  const modelItems = model && !models.some((m) => m.value === model) ? [...models, { value: model, label: model }] : models;
  const pickHarness = (id: string) => {
    setProvider(id);
    const next = harnesses.find((h) => h.id === id);
    if (!next?.models.some((m) => m.slug === model)) setModel(next?.models[0]?.slug ?? "");
  };
  return (
    <SettingsSection
      id="mine"
      title="Your jobs"
      description="What your own tasks start on, whatever the team and the repository use. A task that names a harness or a place still gets that one."
    >
      <Card>
        <CardContent className="flex flex-col gap-5">
          <div className="grid gap-5 sm:grid-cols-2">
            <Pick id="my-harness" label="Harness" items={harnessItems(harnesses, mine?.provider, "Team default")} value={provider} onChange={pickHarness} hint="The enabled harnesses on the machines your jobs can run on." />
            <Pick id="my-model" label="Model" items={provider === TEAM ? [{ value: "", label: "Team default" }] : modelItems} value={provider === TEAM ? "" : model} onChange={setModel} disabled={provider === TEAM} />
            <Pick id="my-execution" label="Run jobs on" items={runsOnItems("Team default")} value={execution} onChange={(v) => setExecution(v as Execution | typeof TEAM)} />
          </div>
          <Failure message={failure} />
        </CardContent>
        <CardFooter className="gap-3 border-t">
          <Button
            disabled={pending || (provider !== TEAM && !model)}
            onClick={() => run(() => saveMySettings({ provider: orNull(provider), model: provider === TEAM ? null : model, execution: orNull<Execution>(execution) }))}
          >
            {pending && <Spinner data-icon="inline-start" />}
            Save
          </Button>
          {saved && <span className="text-sm text-muted-foreground">Saved. Your next launch uses it.</span>}
        </CardFooter>
      </Card>
    </SettingsSection>
  );
}

/** One repository as this person uses it: whether their forms offer it, whether it is their default, and what their jobs there start on. */
export function MyRepository({
  row,
  mine,
  isDefault,
  ownDefault,
  harnesses,
}: {
  row: RepoSettingsRow;
  mine: PersonRepoRow | undefined;
  /** Where their new tasks go when they name none, by their choice or the team's. */
  isDefault: boolean;
  /** That is their own choice. */
  ownDefault: boolean;
  harnesses: readonly Harness[];
}) {
  const [shown, setShown] = useState(!mine?.hidden);
  const [provider, setProvider] = useState(mine?.provider ?? TEAM);
  const [execution, setExecution] = useState<Execution | typeof TEAM>(mine?.execution ?? TEAM);
  const { failure, saved, pending, run } = useSave();
  return (
    <div className="flex flex-col gap-4 px-4.5 py-4">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-sm font-medium">For you</h3>
        {!isDefault && (
          <Button variant="outline" size="sm" className="ml-auto" disabled={pending || !row.enabled} onClick={() => run(() => saveMyDefaultRepository({ repo: row.repo }))}>
            Make my default
          </Button>
        )}
        {ownDefault && (
          <Button variant="ghost" size="sm" className="ml-auto" disabled={pending} onClick={() => run(() => saveMyDefaultRepository({ repo: null }))}>
            Use the team&apos;s default instead
          </Button>
        )}
      </div>
      <Field>
        <FieldLabel>
          <Switch checked={shown || isDefault} onCheckedChange={setShown} disabled={isDefault} />
          I use this repository
        </FieldLabel>
        <FieldDescription>{isDefault ? "Your new tasks go here unless they name another repository." : "Off leaves it out of the list when you file a task. Nobody else is affected."}</FieldDescription>
      </Field>
      <div className="grid grid-cols-2 gap-4">
        <Pick id="my-repo-harness" label="My harness" items={harnessItems(harnesses, mine?.provider, "My settings")} value={provider} onChange={setProvider} />
        <Pick id="my-repo-runs-on" label="My jobs run on" items={runsOnItems("My settings")} value={execution} onChange={(v) => setExecution(v as Execution | typeof TEAM)} />
      </div>
      <Failure message={failure} />
      <div className="flex items-center gap-3">
        <Button
          size="sm"
          disabled={pending}
          onClick={() => run(() => saveMyRepository({ repo: row.repo, hidden: !shown && !isDefault, provider: orNull(provider), execution: orNull<Execution>(execution) }))}
        >
          {pending && <Spinner data-icon="inline-start" />}
          Save for me
        </Button>
        {saved && <span className="text-sm text-muted-foreground">Saved.</span>}
      </div>
    </div>
  );
}
