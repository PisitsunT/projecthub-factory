"use client";

import { useRouter } from "next/navigation";
import { startTransition, useState, useTransition, type ReactNode } from "react";
import { saveMyDefaultRepository, saveMyRepository } from "@/app/actions/personal";
import { makeDefaultRepository, saveRepository } from "@/app/actions/repositories";
import { Button } from "@/components/ui/button";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { toastManager } from "@/components/ui/toast";
import type { PersonRepoRow, RepoSettingsRow } from "@/db/schema";
import { DEFAULT_BASE } from "@/lib/base-branch";
import { CI_INTAKE_LABELS, CI_INTAKE_MODES, type CiIntake } from "@/lib/ci-intake";
import type { Execution } from "@/lib/execution";
import type { Harness } from "@/lib/harness";
import { AUTONOMY_LABELS, AUTONOMY_LEVELS, type Autonomy } from "@/lib/merge-decision";
import { displayName } from "@/lib/repo-name";
import { FIX_ROUNDS_MAX } from "@/lib/pr-fixes";
import type { SettingsOutcome } from "@/lib/settings";
import { TEST_PRUNE_LABELS, TEST_PRUNE_MODES, type TestPrune } from "@/lib/test-prune";
import { useCan } from "./access";
import { PANE_BODY, Section } from "./list-page";
import { saying, useTeamAction } from "./people";
import { Failure, harnessItems, less, orNull, Pick, runsOnItems, TEAM } from "./pick";

// The two forms of a repository's pane. Each shows what is saved with the viewer's edits over it;
// the page keeps the edits, so they are still there after a look at another tab or repository.

type Place = Execution | typeof TEAM;

type Mine = { shown: boolean; provider: string; execution: Place };
type Rules = { displayName: string; taskPrefix: string; baseBranch: string; enabled: boolean; provider: string; execution: Place; autonomy: Autonomy; ciIntake: CiIntake; testPrune: TestPrune; fixRounds: number; requireBugbot: boolean };

/** What the viewer changed in one repository and has not saved. */
export type Edits = { mine: Partial<Mine>; rules: Partial<Rules> };
export const NO_EDITS: Edits = { mine: {}, rules: {} };

type EditsOf<T> = { edits: Partial<T>; onEdits: (change: (edits: Partial<T>) => Partial<T>) => void };

const savedMine = (mine: PersonRepoRow | undefined): Mine => ({ shown: !mine?.hidden, provider: mine?.provider ?? TEAM, execution: mine?.execution ?? TEAM });
const savedRules = (row: RepoSettingsRow): Rules => ({
  displayName: displayName(row),
  taskPrefix: row.task_prefix,
  baseBranch: row.base_branch ?? "",
  enabled: row.enabled,
  provider: row.provider ?? TEAM,
  execution: row.execution ?? TEAM,
  autonomy: row.autonomy,
  ciIntake: row.ci_intake,
  testPrune: row.test_prune,
  fixRounds: row.fix_rounds,
  requireBugbot: row.require_bugbot,
});

const keysOf = <T extends object>(edits: Partial<T>) => Object.keys(edits) as (keyof T)[];
const changed = <T extends object>(saved: T, edits: Partial<T>) => keysOf(edits).some((key) => edits[key] !== saved[key]);

export const mineChanged = (mine: PersonRepoRow | undefined, edits: Edits) => changed(savedMine(mine), edits.mine);
export const rulesChanged = (row: RepoSettingsRow, edits: Edits) => changed(savedRules(row), edits.rules);

/** A form with its Save and Discard, which show only while something is changed. */
function EditedForm<T extends object>({ saved, edits, onEdits, note, send, children }: EditsOf<T> & { saved: T; note: string; send: (values: T) => Promise<SettingsOutcome>; children: ReactNode }) {
  const router = useRouter();
  const [failure, setFailure] = useState<string | null>(null);
  const [pending, startSaving] = useTransition();
  const values = { ...saved, ...edits };
  const save = () => {
    setFailure(null);
    startSaving(async () => {
      const outcome = await send(values).catch((e: unknown) => ({ ok: false as const, message: e instanceof Error ? e.message : String(e) }));
      if (!outcome.ok) return setFailure(outcome.message);
      toastManager.add({ type: "success", title: "Saved." });
      // Together, so the old values never show in between.
      startTransition(() => {
        onEdits((now) => less(now, values));
        router.refresh();
      });
    });
  };
  return (
    <form
      className="flex flex-1 flex-col"
      onSubmit={(event) => {
        event.preventDefault();
        if (changed(saved, edits) && !pending) save();
      }}
    >
      <div className={`${PANE_BODY} flex-1 gap-6`}>{children}</div>
      {changed(saved, edits) && (
        <div data-bottom-bar className="sticky bottom-0 z-10 flex flex-col gap-2 border-t bg-card px-4.5 py-3">
          <Failure message={failure} />
          <div className="flex items-center gap-2">
            <p className="min-w-0 flex-1 text-sm text-muted-foreground">{note}</p>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={pending}
              onClick={() => {
                setFailure(null);
                onEdits(() => ({}));
              }}
            >
              Discard
            </Button>
            <Button type="submit" size="sm" loading={pending}>
              Save
            </Button>
          </div>
        </div>
      )}
    </form>
  );
}

function DefaultBox({ title, line, children }: { title: string; line: string; children: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center gap-3 rounded-lg border p-3 text-sm">
      <div className="min-w-0 flex-1 basis-48">
        <p className="font-medium">{title}</p>
        <p className="text-pretty text-muted-foreground">{line}</p>
      </div>
      {children}
    </div>
  );
}

/** The repository as this person uses it: whether their forms offer it, what their jobs there start on, and whether it is their default. */
export function MyRepository({
  row,
  mine,
  isDefault,
  ownDefault,
  harnesses,
  edits,
  onEdits,
}: EditsOf<Mine> & {
  row: RepoSettingsRow;
  mine: PersonRepoRow | undefined;
  /** Where their new tasks go when they name none, by their choice or the team's. */
  isDefault: boolean;
  /** That is their own choice. */
  ownDefault: boolean;
  harnesses: readonly Harness[];
}) {
  const { pending, run } = useTeamAction();
  const saved = savedMine(mine);
  const values = { ...saved, ...edits };
  const set = (edit: Partial<Mine>) => onEdits((now) => ({ ...now, ...edit }));
  const makeDefault = (repo: string | null) => run(() => saying(repo ? `${displayName(row)} is your default.` : "You use the team's default.", saveMyDefaultRepository({ repo })));
  return (
    <EditedForm
      saved={saved}
      edits={edits}
      onEdits={onEdits}
      note="Only for you."
      send={(v) => saveMyRepository({ repo: row.repo, hidden: !v.shown && !isDefault, provider: orNull(v.provider), execution: orNull<Execution>(v.execution) })}
    >
      <p className="text-sm text-muted-foreground">Only for your own jobs. Nobody else is affected.</p>
      <Field>
        <FieldLabel>
          <Switch checked={values.shown || isDefault} onCheckedChange={(shown) => set({ shown })} disabled={isDefault} />
          I use this repository
        </FieldLabel>
        <FieldDescription>{isDefault ? "It is your default, so it stays in your list." : "Off leaves it out of the list when you file a task."}</FieldDescription>
      </Field>
      <div className="grid gap-4 sm:grid-cols-2">
        <Pick id="my-repo-harness" label="My harness" items={harnessItems(harnesses, mine?.provider, "My settings")} value={values.provider} onChange={(provider) => set({ provider })} />
        <Pick id="my-repo-runs-on" label="My jobs run on" items={runsOnItems("My settings")} value={values.execution} onChange={(v) => set({ execution: v as Place })} />
      </div>
      <DefaultBox title={isDefault ? "Your default" : "Not your default"} line="Your new tasks go to your default when they name no repository.">
        {!isDefault && (
          <Button type="button" variant="outline" size="sm" disabled={pending || !row.enabled} onClick={() => makeDefault(row.repo)}>
            Make my default
          </Button>
        )}
        {ownDefault && (
          <Button type="button" variant="outline" size="sm" disabled={pending} onClick={() => makeDefault(null)}>
            Use the team&apos;s
          </Button>
        )}
      </DefaultBox>
    </EditedForm>
  );
}

const TEST_PRUNE: Record<TestPrune, string> = {
  off: "Nobody is asked to look for tests that no longer test anything.",
  backlog: "About once a week, a task to delete up to three stale tests goes to the backlog for someone to start. Its pull request always waits for your review.",
  ready: "About once a week, a task to delete up to three stale tests is filed and started at once. Its pull request always waits for your review.",
};

const CI_INTAKE: Record<CiIntake, string> = {
  off: "A failing check on the base branch files nothing.",
  backlog: "When a required check fails on the base branch, its failed GitHub Actions jobs run once more. If they fail again, a bug task goes to the backlog for someone to start.",
  ready: "When a required check fails on the base branch, its failed GitHub Actions jobs run once more. If they fail again, a bug task is filed and started at once.",
};

const MERGING: Record<Autonomy, string> = {
  off: "Every pull request waits for your review. The factory evaluates nothing.",
  trial: "The factory says whether it would merge each pull request, but never merges.",
  auto: "The factory merges a pull request it is confident about when its checks are green, it has no conflicts, Bugbot is clear and it was verified as it is now.",
};

/** What the repository does for everyone, which an owner of its project changes. */
export function TeamRules({ row, harnesses, edits, onEdits }: EditsOf<Rules> & { row: RepoSettingsRow; harnesses: readonly Harness[] }) {
  const admin = useCan("admin");
  const { pending, run } = useTeamAction();
  const saved = savedRules(row);
  const values = { ...saved, ...edits };
  const set = (edit: Partial<Rules>) => onEdits((now) => ({ ...now, ...edit }));
  const prefix = values.taskPrefix.trim() || "PREFIX";
  return (
    <EditedForm
      saved={saved}
      edits={edits}
      onEdits={onEdits}
      note="New jobs use it, for everyone."
      send={(v) => saveRepository({ ...v, repo: row.repo, provider: orNull(v.provider), execution: orNull<Execution>(v.execution) })}
    >
      <Section title="Tasks">
        <Field>
          <FieldLabel>
            <Switch checked={values.enabled} onCheckedChange={(enabled) => set({ enabled })} disabled={row.is_default} />
            Takes new jobs
          </FieldLabel>
          <FieldDescription>
            {row.is_default ? "The factory's default always takes them." : "Off sends an issue labeled with it to the factory's default, and the issue is told why."}
          </FieldDescription>
        </Field>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field>
            <FieldLabel htmlFor="repo-name">Display name</FieldLabel>
            <Input id="repo-name" value={values.displayName} onChange={(e) => set({ displayName: e.target.value })} />
          </Field>
          <Field>
            <FieldLabel htmlFor="repo-prefix">Task prefix</FieldLabel>
            <Input id="repo-prefix" value={values.taskPrefix} onChange={(e) => set({ taskPrefix: e.target.value.toUpperCase() })} maxLength={10} spellCheck={false} autoComplete="off" className="font-mono" />
          </Field>
        </div>
        <p className="text-sm text-pretty text-muted-foreground">
          New tasks are numbered {prefix}-1, {prefix}-2 and so on; those already filed keep their number. With Linear on, the name is also its Repository label, so run the label sync after a rename.
        </p>
      </Section>
      <Section title="Jobs">
        <Field>
          <FieldLabel htmlFor="repo-base">Base branch</FieldLabel>
          <Input id="repo-base" value={values.baseBranch} onChange={(e) => set({ baseBranch: e.target.value })} placeholder={DEFAULT_BASE} spellCheck={false} autoCapitalize="none" className="font-mono" />
          <FieldDescription>Jobs start from it and their pull requests merge into it. One already running keeps the branch it started with.</FieldDescription>
        </Field>
        <div className="grid gap-4 sm:grid-cols-2">
          <Pick id="repo-harness" label="Default harness" items={harnessItems(harnesses, row.provider, "Settings default")} value={values.provider} onChange={(provider) => set({ provider })} />
          <Pick id="repo-runs-on" label="Default runs on" items={runsOnItems("Settings default")} value={values.execution} onChange={(v) => set({ execution: v as Place })} />
        </div>
        <p className="text-sm text-pretty text-muted-foreground">
          What a task names comes first, then each person&apos;s own choice, then these. A local run needs a checkout on the machine; without one the job runs in a cloud sandbox, or waits until it can.
        </p>
      </Section>
      <Section title="Merging">
        <Pick
          id="repo-autonomy"
          label="The factory merges"
          items={AUTONOMY_LEVELS.map((level) => ({ value: level, label: AUTONOMY_LABELS[level] }))}
          value={values.autonomy}
          onChange={(v) => set({ autonomy: v as Autonomy })}
          hint={MERGING[values.autonomy]}
        />
        <Field>
          <FieldLabel>
            <Switch checked={values.requireBugbot} onCheckedChange={(requireBugbot) => set({ requireBugbot })} />
            Require Bugbot review
          </FieldLabel>
          <FieldDescription>A pull request waits for it, and doesn&apos;t merge on its own with an unresolved medium or high finding. Turn it off for a repository without Bugbot.</FieldDescription>
        </Field>
        <Pick
          id="repo-fix-rounds"
          label="Send a failing pull request back to its agent"
          items={Array.from({ length: FIX_ROUNDS_MAX + 1 }, (_, n) => ({ value: String(n), label: n === 0 ? "Never" : n === 1 ? "Once" : `Up to ${n} times` }))}
          value={String(values.fixRounds)}
          onChange={(v) => set({ fixRounds: Number(v) })}
          hint={
            values.fixRounds === 0
              ? "A pull request whose checks fail after the agent finished comes to you."
              : "When checks fail after the agent finished, or a required Bugbot review has open medium or high findings, it gets the logs and fixes them. Each round costs another run. After the last one it comes to you."
          }
        />
      </Section>
      <Section title="CI failures">
        <Pick
          id="repo-ci-intake"
          label="A red base branch becomes a task"
          items={CI_INTAKE_MODES.map((mode) => ({ value: mode, label: CI_INTAKE_LABELS[mode] }))}
          value={values.ciIntake}
          onChange={(v) => set({ ciIntake: v as CiIntake })}
          hint={CI_INTAKE[values.ciIntake]}
        />
      </Section>
      <Section title="Stale tests">
        <Pick
          id="repo-test-prune"
          label="A regular task to delete them"
          items={TEST_PRUNE_MODES.map((mode) => ({ value: mode, label: TEST_PRUNE_LABELS[mode] }))}
          value={values.testPrune}
          onChange={(v) => set({ testPrune: v as TestPrune })}
          hint={TEST_PRUNE[values.testPrune]}
        />
      </Section>
      {admin && (
        <DefaultBox title={row.is_default ? "The factory's default" : "Not the factory's default"} line="Tasks that name no repository go there, for everyone without a default of their own.">
          {!row.is_default && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={pending || !row.enabled}
              onClick={() => run(() => saying(`${displayName(row)} is the factory's default.`, makeDefaultRepository({ repo: row.repo })))}
            >
              Make factory default
            </Button>
          )}
        </DefaultBox>
      )}
    </EditedForm>
  );
}
