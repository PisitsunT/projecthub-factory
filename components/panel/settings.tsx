"use client";

import { ArrowLeftIcon } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { startTransition, useState, useTransition, type ReactNode } from "react";
import { saveNotifications } from "@/app/actions/notifications";
import { saveMySettings } from "@/app/actions/personal";
import { saveSettings } from "@/app/actions/settings";
import { Button } from "@/components/ui/button";
import { Select, SelectGroup, SelectGroupLabel, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "@/components/ui/select";
import { toastManager } from "@/components/ui/toast";
import type { MachineRow, NotificationSettingsRow, PersonSettingsRow, SettingsRow } from "@/db/schema";
import { DEFAULT_EXECUTION, EXECUTIONS, type Execution } from "@/lib/execution";
import { harnessLabel, trackingOf, type Harness } from "@/lib/harness";
import { reportedHarnesses, reportedSandbox } from "@/lib/machine";
import { parseNotificationConfig, type SlackTarget } from "@/lib/notifications";
import { cn } from "@/lib/utils";
import { useCan, useMe } from "./access";
import { plural } from "./list-page";
import { PanelFooter, PanelHeader } from "./panel-header";
import { Failure, orNull, TEAM, type Item } from "./pick";
import { useFeed, type Feed } from "./sealed";
import { CloudSection, sandboxChecks } from "./settings-cloud";
import { Heading, LINK, Note, Row, Rows, useEdits, When } from "./settings-parts";
import { MySlackBlock, slackConfig, slackProblem, SlackSection, slackShows, slackValues, type SlackState } from "./settings-slack";
import { useAfterHydration, useNow } from "./time";
import { useUnsaved } from "./unsaved";

const CLOCK_TICK_MS = 30_000;

const SECTIONS = ["mine", "team", "cloud", "slack"] as const;
type SectionKey = (typeof SECTIONS)[number];
const SECTION_LABELS: Record<SectionKey, string> = { mine: "Your jobs", team: "New jobs", cloud: "Cloud sandboxes", slack: "Slack notifications" };
const isSection = (value: string | undefined): value is SectionKey => SECTIONS.some((s) => s === value);
const sectionHref = (section: SectionKey) => `/settings?section=${section}`;

const PLACES: Record<Execution, string> = { local: "A machine", modal: "Cloud sandbox", box: "Upstash Box" };
const SLACK_LINE: Record<SlackTarget, string> = { owner: "Direct message", channel: "A channel", off: "Off" };

/** No row is saved for the team, so each runner uses what its own config names. */
const UNSET = "not-set";

/** A harness and one of its models as one choice. */
const choice = (provider: string, model: string) => JSON.stringify([provider, model]);
const chosen = (value: string) => {
  const [provider, model] = JSON.parse(value) as [string, string];
  return { provider, model };
};

type Group = { id: string; name: string; items: Item[] };

const groupsOf = (harnesses: readonly Harness[]): Group[] =>
  harnesses
    .filter((h) => h.models.length > 0)
    .map((h) => ({
      id: h.id,
      name: harnesses.some((other) => other.id !== h.id && other.name === h.name) ? `${h.name}, ${h.id}` : h.name,
      items: h.models.map((m) => ({ value: choice(h.id, m.slug), label: m.name })),
    }));

const reports = (groups: readonly Group[], value: string) => groups.some((g) => g.items.some((i) => i.value === value));

function modelLabel(groups: readonly Group[], value: string) {
  for (const { name, items } of groups) {
    const item = items.find((i) => i.value === value);
    if (item) return `${item.label} (${name})`;
  }
  const { provider, model } = chosen(value);
  return `${model} (${groups.find((g) => g.id === provider)?.name ?? harnessLabel(provider)})`;
}

/** Every model of every harness in one list, under the harness it runs on. A choice nothing reports now stays in it. */
function ModelRow({ id, hint, first, groups, saved, value, onChange }: { id: string; hint: string; first?: Item; groups: readonly Group[]; saved: string; value: string; onChange: (value: string) => void }) {
  const lost = saved !== first?.value && !reports(groups, saved) ? { value: saved, label: `${modelLabel(groups, saved)}, not reported now` } : null;
  const named = groups.flatMap((g) => g.items.map((i) => ({ value: i.value, label: modelLabel(groups, i.value) })));
  return (
    <Row id={id} label="Model" hint={hint}>
      <Select items={[...(first ? [first] : []), ...(lost ? [lost] : []), ...named]} value={value} onValueChange={(next) => next !== null && onChange(next)}>
        <SelectTrigger id={id}>
          <SelectValue />
        </SelectTrigger>
        <SelectPopup>
          {first && <SelectItem value={first.value}>{first.label}</SelectItem>}
          {lost && <SelectItem value={lost.value}>{lost.label}</SelectItem>}
          {groups.map((g) => (
            <SelectGroup key={g.id}>
              <SelectGroupLabel>{g.name}</SelectGroupLabel>
              {g.items.map((item) => (
                <SelectItem key={item.value} value={item.value}>
                  {item.label}
                </SelectItem>
              ))}
            </SelectGroup>
          ))}
        </SelectPopup>
      </Select>
    </Row>
  );
}

function PlaceRow({ id, hint, first, value, onChange }: { id: string; hint: string; first?: Item; value: string; onChange: (value: string) => void }) {
  const items = [...(first ? [first] : []), ...EXECUTIONS.map((e) => ({ value: e as string, label: PLACES[e] }))];
  return (
    <Row id={id} label="Run on" hint={hint}>
      <Select items={items} value={value} onValueChange={(next) => next !== null && onChange(next)}>
        <SelectTrigger id={id}>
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
    </Row>
  );
}

const CloudWarning = ({ admin }: { admin: boolean }) => (
  <Note>
    Cloud sandboxes aren&apos;t ready, so jobs would wait.{" "}
    {admin ? (
      <Link href={sectionHref("cloud")} scroll={false} className={LINK}>
        See what is missing
      </Link>
    ) : (
      "Ask an admin."
    )}
  </Note>
);

const NoModels = () => <Note>No machine has reported its models yet. Runners report them when they start and every few minutes.</Note>;

function TrackingNote({ harnesses, value }: { harnesses: readonly Harness[]; value: string }) {
  const { provider } = chosen(value);
  const harness = harnesses.find((h) => h.id === provider);
  const tracking = trackingOf(harness?.driver ?? provider);
  if (tracking === "full") return null;
  const name = harness?.name ?? harnessLabel(provider);
  return (
    <Note>
      {tracking === "stages"
        ? `${name} jobs show their stages, and their cost once it can be read. One that goes quiet isn't nudged.`
        : `${name} jobs show no stages, agents or cost here, and one that goes quiet isn't nudged. Check them in T3.`}
    </Note>
  );
}

/** What Save would do in the open section. */
type Form = { changes: number; problem: string | null; discard: () => void; save: () => Promise<{ ok: true; message: string; settle: () => void } | { ok: false; message: string }> };

/** Everyone who works sets what their own jobs start on and connects their Slack account; an admin also sets what everyone's do, and sees to the cloud sandboxes and Slack. */
export function Settings({
  machines,
  saved,
  mine,
  notifications,
  slack,
  section,
}: {
  machines: Feed<MachineRow>;
  saved: SettingsRow | null;
  mine: PersonSettingsRow | null;
  notifications: NotificationSettingsRow | null;
  slack: SlackState;
  section: string | undefined;
}) {
  const admin = useCan("admin");
  const me = useMe();
  const router = useRouter();
  const { rows, status } = useFeed(machines, "/api/live/machines");
  const now = useNow(CLOCK_TICK_MS) ?? 0;
  const browserZone = useAfterHydration(() => Intl.DateTimeFormat().resolvedOptions().timeZone, "UTC");

  // Without one picked, a narrow screen shows the menu and a wide one the first section.
  const picked = admin && isSection(section) ? section : null;
  const open = picked ?? "mine";

  const reported = reportedHarnesses(rows, now);
  const harnesses = reported?.filter((h) => h.enabled) ?? [];
  const groups = groupsOf(harnesses);

  const sandbox = reportedSandbox(rows, now);
  const best = sandbox && JSON.stringify(sandbox);
  const sandboxMachine = rows.find((r) => JSON.stringify(reportedSandbox([r], now)) === best)?.name ?? "the runner's machine";
  const checks = sandbox && sandboxChecks(sandbox, sandboxMachine);
  const missing = checks?.filter((c) => c.tone === "missing").length ?? 0;
  // A member sees only some machines, so none of those reporting it says nothing about the rest.
  const cloudBlocked = checks ? missing > 0 : admin;

  const myEdits = useEdits({ model: mine?.provider && mine.model ? choice(mine.provider, mine.model) : TEAM, execution: (mine?.execution ?? TEAM) as Execution | typeof TEAM });
  const savedTeam = { model: saved ? choice(saved.provider, saved.model) : UNSET, execution: saved?.execution ?? DEFAULT_EXECUTION };
  const teamEdits = useEdits(savedTeam);
  const slackEdits = useEdits(slackValues(parseNotificationConfig(notifications?.config), browserZone), slackShows);
  useUnsaved("Settings", () => myEdits.changes + teamEdits.changes + slackEdits.changes > 0);

  const teamProblem = () => {
    const { model } = teamEdits.values;
    if (model === UNSET) return "Pick a model to save";
    return reported && !reports(groups, model) ? "Pick a model your machines report to save" : null;
  };
  const forms: Record<SectionKey, Form | null> = {
    mine: {
      changes: myEdits.changes,
      problem: null,
      discard: myEdits.discard,
      save: async () => {
        const sent = myEdits.toSave;
        const outcome = await saveMySettings({ ...(sent.model === TEAM ? { provider: null, model: null } : chosen(sent.model)), execution: orNull<Execution>(sent.execution) });
        return outcome.ok ? { ok: true, message: "Saved. Your next job uses it.", settle: () => myEdits.settle(sent) } : outcome;
      },
    },
    team: {
      changes: teamEdits.changes,
      problem: teamProblem(),
      discard: teamEdits.discard,
      save: async () => {
        const sent = teamEdits.toSave;
        const outcome = await saveSettings({ ...chosen(sent.model), execution: sent.execution });
        return outcome.ok ? { ok: true, message: "Saved. The next job uses it.", settle: () => teamEdits.settle(sent) } : outcome;
      },
    },
    cloud: null,
    slack: {
      changes: slackEdits.changes,
      problem: slackProblem(slackEdits.values),
      discard: slackEdits.discard,
      save: async () => {
        const sent = slackEdits.toSave;
        const outcome = await saveNotifications(slackConfig(sent));
        return outcome.ok ? { ok: true, message: outcome.message ?? "Saved. The next message uses it.", settle: () => slackEdits.settle(sent) } : outcome;
      },
    },
  };

  const [failures, setFailures] = useState<Partial<Record<SectionKey, string>>>({});
  const [saving, startSaving] = useTransition();
  const fail = (key: SectionKey, message: string | undefined) => setFailures((all) => ({ ...all, [key]: message }));
  const save = (key: SectionKey, form: Form) => {
    fail(key, undefined);
    startSaving(async () => {
      const outcome = await form.save().catch((e: unknown) => ({ ok: false as const, message: e instanceof Error ? e.message : String(e) }));
      if (!outcome.ok) return fail(key, outcome.message);
      toastManager.add({ type: "success", title: outcome.message });
      // Together, so the old values never show in between.
      startTransition(() => {
        outcome.settle();
        router.refresh();
      });
    });
  };

  const teamModel = saved ? modelLabel(groups, savedTeam.model) : null;
  const mineChosen = myEdits.values.model === TEAM ? null : myEdits.values.model;
  const mineGone = mineChosen !== null && reported !== null && !harnesses.some((h) => h.id === chosen(mineChosen).provider);
  const startsOn = mineChosen && !mineGone ? modelLabel(groups, mineChosen) : teamModel;
  const myPlace = orNull<Execution>(myEdits.values.execution) ?? savedTeam.execution;

  const content: Record<SectionKey, () => ReactNode> = {
    mine: () => (
      <>
        <Heading title="Your jobs">What the tasks that are yours start on. Only you see and change this.</Heading>
        <Rows>
          <ModelRow
            id="my-model"
            hint="Models of the machines your jobs can run on"
            first={{ value: TEAM, label: `Team default: ${teamModel ?? "not set"}` }}
            groups={groups}
            saved={mine?.provider && mine.model ? choice(mine.provider, mine.model) : TEAM}
            value={myEdits.values.model}
            onChange={(model) => myEdits.set({ model })}
          />
          <PlaceRow
            id="my-place"
            hint="A machine is yours, or one shared with you"
            first={{ value: TEAM, label: `Team default: ${PLACES[savedTeam.execution].toLowerCase()}` }}
            value={myEdits.values.execution}
            onChange={(execution) => myEdits.set({ execution: execution as Execution | typeof TEAM })}
          />
        </Rows>
        {reported === null && <NoModels />}
        {mineGone && <Note>No machine you can use offers {modelLabel(groups, mineChosen)} now. Until one does, your jobs start on the team&apos;s model.</Note>}
        {myPlace === "modal" && cloudBlocked && <CloudWarning admin={admin} />}
        <div className="flex flex-col gap-1 rounded-lg bg-muted px-3.5 py-3 text-sm text-pretty">
          <p>
            {myEdits.changes > 0 ? "Once saved, your next task starts with " : "Your next task starts with "}
            {startsOn ? <strong className="font-semibold">{startsOn}</strong> : "the model its machine is set to"}, {myPlace === "modal" ? "in a cloud sandbox" : "on a machine"}.
          </p>
          <p className="text-muted-foreground">
            {mineChosen && myEdits.values.execution !== TEAM ? "This also beats what a repository uses by default. " : "A repository with its own default uses that where you left the team's. "}
            A task that names a model or place always gets it. For one repository only, choose under{" "}
            <Link href="/repositories" className={LINK}>
              Repositories
            </Link>
            .
          </p>
        </div>
        <MySlackBlock slack={slack} admin={admin} />
      </>
    ),
    team: () => (
      <>
        <Heading title="New jobs">What everyone&apos;s jobs start on, unless the person or the repository chose something else. Running jobs keep theirs.</Heading>
        <Rows>
          <ModelRow
            id="team-model"
            hint="Models your machines report"
            first={saved ? undefined : { value: UNSET, label: "Not set" }}
            groups={groups}
            saved={savedTeam.model}
            value={teamEdits.values.model}
            onChange={(model) => teamEdits.set({ model })}
          />
          <PlaceRow id="team-place" hint="A machine is the person's own, or a shared one" value={teamEdits.values.execution} onChange={(execution) => teamEdits.set({ execution: execution as Execution })} />
        </Rows>
        {reported === null && <NoModels />}
        {teamEdits.values.model !== UNSET && <TrackingNote harnesses={harnesses} value={teamEdits.values.model} />}
        {teamEdits.values.execution === "modal" && cloudBlocked && <CloudWarning admin={admin} />}
        <p className="text-sm text-pretty text-muted-foreground">
          {saved ? (
            <>
              Last changed by {saved.updated_by === me ? "you" : saved.updated_by}, <When date={saved.updated_at} />
            </>
          ) : (
            "Until a model is picked here, each runner uses the one in its own config."
          )}
        </p>
      </>
    ),
    cloud: () => <CloudSection checks={checks} maxParallel={sandbox?.maxParallel} isDefault={savedTeam.execution === "modal"} teamHref={sectionHref("team")} />,
    slack: () => <SlackSection values={slackEdits.values} set={slackEdits.set} unsaved={slackEdits.changes > 0} slack={slack} />,
  };

  const lines: Record<SectionKey, string> = {
    mine: mine?.provider && mine.model ? modelLabel(groups, choice(mine.provider, mine.model)) : mine?.execution ? PLACES[mine.execution] : "Team default",
    team: teamModel ?? "Not set",
    cloud: cloudBlocked ? "Not ready" : "Ready",
    slack: SLACK_LINE[parseNotificationConfig(notifications?.config).target],
  };
  const warning = (key: SectionKey) => (forms[key]?.changes ? "Not saved" : key === "cloud" && missing > 0 ? `${missing} missing` : null);
  const item = (key: SectionKey) => (
    <li key={key}>
      <Link
        href={sectionHref(key)}
        scroll={false}
        data-section={key}
        aria-current={key === picked ? "page" : undefined}
        className={cn(
          "flex items-center gap-2 rounded-md px-2.5 py-2 text-sm outline-none transition-colors duration-150 hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-ring max-lg:py-3",
          key === open && "lg:bg-accent",
        )}
      >
        <span className="min-w-0 flex-1">
          <span className="block">{SECTION_LABELS[key]}</span>
          <span className="block truncate text-xs text-muted-foreground">{lines[key]}</span>
        </span>
        {warning(key) && <span className="shrink-0 text-xs text-warning">{warning(key)}</span>}
      </Link>
    </li>
  );

  const form = forms[open];
  const failure = failures[open] ?? null;
  return (
    <>
      <PanelHeader title="Settings" />
      <div className={cn("grid min-h-0 flex-1 grid-cols-1", admin && "lg:grid-cols-[250px_minmax(0,1fr)]")}>
        {admin && (
          <nav aria-label="Settings" className={cn("min-h-0 overflow-y-auto p-2 lg:border-r", picked && "max-lg:hidden")}>
            <h2 className="px-2.5 pt-2 pb-1 text-xs text-muted-foreground">Only you</h2>
            <ul>{item("mine")}</ul>
            <h2 className="px-2.5 pt-4 pb-1 text-xs text-muted-foreground">Everyone</h2>
            <ul>{SECTIONS.filter((key) => key !== "mine").map(item)}</ul>
          </nav>
        )}
        <form
          aria-label={SECTION_LABELS[open]}
          className={cn("flex min-h-0 min-w-0 flex-col", admin && !picked && "max-lg:hidden")}
          onSubmit={(event) => {
            event.preventDefault();
            if (form && form.changes > 0 && !form.problem && !saving) save(open, form);
          }}
        >
          <div key={open} className="min-h-0 flex-1 overflow-y-auto">
            <div className="flex max-w-2xl flex-col gap-5 p-4 md:p-6">
              {admin && (
                <Link href="/settings" scroll={false} className="flex items-center gap-1.5 self-start text-sm text-muted-foreground hover:text-foreground lg:hidden">
                  <ArrowLeftIcon className="size-4" />
                  All settings
                </Link>
              )}
              {content[open]()}
            </div>
          </div>
          {form && form.changes > 0 && (
            <div data-bottom-bar className="flex shrink-0 flex-col gap-2 border-t bg-card px-4 py-2.5 md:px-6">
              <Failure message={failure} />
              <div className="flex items-center gap-2">
                <p role="status" className="min-w-0 flex-1 text-sm">
                  {form.problem ?? `${plural(form.changes, "change", "changes")} not saved`}
                </p>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={saving}
                  onClick={() => {
                    fail(open, undefined);
                    form.discard();
                  }}
                >
                  Discard
                </Button>
                <Button type="submit" size="sm" loading={saving} disabled={form.problem !== null}>
                  Save
                </Button>
              </div>
            </div>
          )}
        </form>
      </div>
      <PanelFooter status={status} />
    </>
  );
}
