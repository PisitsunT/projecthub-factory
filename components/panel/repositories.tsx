"use client";

import { ExternalLinkIcon } from "lucide-react";
import Link from "next/link";
import { useMemo, useRef, useState, type ReactNode } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty";
import { Tabs, TabsList, TabsPanel, TabsTab } from "@/components/ui/tabs";
import type { MachineRow, RepoSettingsRow } from "@/db/schema";
import { baseBranch } from "@/lib/base-branch";
import type { Harness } from "@/lib/harness";
import { isOnline, parseInventory, rebuildText, reportedDrift, reportedHarnesses, reportedSandbox, sandboxLogin, UNKNOWN } from "@/lib/machine";
import { AUTONOMY_LABELS } from "@/lib/merge-decision";
import { repoImage } from "@/lib/onboarding";
import { personalRegistry, type PersonalRepo, type PersonPrefs } from "@/lib/personal-registry";
import { displayName } from "@/lib/repo-name";
import type { RepoStats } from "@/lib/repositories";
import { cn } from "@/lib/utils";
import { useCan, useCanIn } from "./access";
import { Fact, Facts, ListBar, ListPage, ListRow, NoMatch, Pane, PANE_BODY, plural, Section } from "./list-page";
import { PanelFooter, PanelHeader, type KeyHint } from "./panel-header";
import { AddRepository, MOVING, OnboardingBadge, RepositorySetup, useOnboardingRefresh } from "./repo-onboarding";
import { mineChanged, MyRepository, NO_EDITS, rulesChanged, TeamRules, type Edits } from "./repository-forms";
import { repositoryProblems, type Problem } from "./repository-problems";
import { useRowKeys } from "./row-keys";
import { useFeed, type Feed } from "./sealed";
import { ShortTime, useNow } from "./time";
import { useUnsaved } from "./unsaved";

const CLOCK_TICK_MS = 30_000;

const LIST_KEYS: readonly KeyHint[] = [
  { keys: ["J", "K"], label: "move" },
  { keys: ["↵"], label: "open" },
  { keys: ["Esc"], label: "close" },
];

const LIST = "/repositories";
const itemHref = (repo: string) => `${LIST}?${new URLSearchParams({ repo })}`;

/** Where a repo's jobs can launch: the machines with a checkout, and a cloud sandbox or why not. */
type Places = { cloud: boolean; cloudNote: string; machines: { id: string; name: string; online: boolean }[] };

/**
 * A cloud sandbox needs a runner that can start one and, for an onboarded repo, its warm image, or
 * the base image while the warm one is outdated.
 */
function placesOf(rows: readonly MachineRow[], now: number, row: RepoSettingsRow): Places {
  const machines = rows
    .filter((m) => parseInventory(m.inventory)?.repos.some((r) => r.origin !== UNKNOWN && r.origin === row.repo))
    .map((m) => ({ id: m.id, name: m.name, online: isOnline(m.last_seen_at, now) }))
    .sort((a, b) => a.name.localeCompare(b.name, "en"));
  const sandbox = reportedSandbox(rows, now);
  const drift = sandbox ? reportedDrift(sandbox) : [];
  if (drift.length > 0) return { cloud: false, cloudNote: rebuildText(drift), machines };
  if (!sandbox?.modal || !sandbox.image || !sandboxLogin(sandbox)) return { cloud: false, cloudNote: "No machine online can start one", machines };
  const info = sandbox.imageInfo;
  const image = repoImage(row, info?.versions ? { versions: info.versions, builtAt: info.builtAt } : null);
  switch (image.kind) {
    case "warm":
      return { cloud: true, cloudNote: "Its own image is ready", machines };
    case "base":
      return { cloud: true, cloudNote: image.outdated ? "From the base image until its own is built again" : "From the base image", machines };
    case "blocked":
      return { cloud: false, cloudNote: row.onboarding_state === "building" ? "Its image is being built" : "No image yet", machines };
    default: {
      const never: never = image;
      throw new Error(`unknown image ${String(never)}`);
    }
  }
}

/** A repository as the list and its pane show it. `row` is as the team set it, `mine` as the viewer's own forms have it. */
type Item = { row: RepoSettingsRow; mine: PersonalRepo; name: string; stats: RepoStats | undefined; places: Places; problems: Problem[]; project: string | undefined };

type Project = { id: string; name: string; runs: boolean };

function Overview({ item, projects, onSetup }: { item: Item; projects: readonly Project[]; onSetup: () => void }) {
  const { row, places, problems, project } = item;
  const runsProject = projects.some((p) => p.id === row.project_id && p.runs);
  return (
    <>
      {problems.length > 0 && (
        <ul aria-label="Needs a look" className="divide-y rounded-lg border border-warning/50">
          {problems.map((p) => (
            <li key={p.label} className="flex flex-wrap items-center gap-3 p-3 text-sm">
              <div className="min-w-0 flex-1 basis-48">
                <p className="break-words text-warning">{p.title}</p>
                <p className="text-pretty break-words text-muted-foreground">{p.fix}</p>
              </div>
              {p.setup && (
                <Button variant="outline" size="sm" onClick={onSetup}>
                  Open setup
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
      <Section title="Where its jobs can run">
        <ul aria-label="Where its jobs can run" className="divide-y rounded-lg border text-sm">
          {places.machines.map((m) => (
            <li key={m.id} className="flex items-baseline gap-3 px-3 py-2">
              <span className="min-w-0 flex-1 truncate">{m.name}</span>
              <span className="shrink-0 text-xs text-muted-foreground">{m.online ? "Local checkout" : "Local checkout, offline now"}</span>
            </li>
          ))}
          <li className="flex items-baseline gap-3 px-3 py-2">
            <span className="shrink-0">Cloud sandbox</span>
            <span className="min-w-0 flex-1 text-right text-xs text-muted-foreground">{places.cloudNote}</span>
          </li>
        </ul>
      </Section>
      <Section title="How it works">
        <Facts>
          <Fact label="Project">
            {project && runsProject ? (
              <Link href={`/projects?${new URLSearchParams({ project: row.project_id! })}`} className="underline underline-offset-2">
                {project}
              </Link>
            ) : (
              (project ?? "None")
            )}
          </Fact>
          <Fact label="New jobs">{row.enabled ? "Takes them" : "Disabled"}</Fact>
          <Fact label="Base branch">
            <span className="font-mono text-xs">{baseBranch(row)}</span>
          </Fact>
          <Fact label="Task numbers">
            <span className="font-mono text-xs">
              {row.task_prefix}-1, {row.task_prefix}-2
            </span>
          </Fact>
          <Fact label="Merging">{AUTONOMY_LABELS[row.autonomy]}</Fact>
          <Fact label="Bugbot review">{row.require_bugbot ? "Required" : "Not required"}</Fact>
        </Facts>
      </Section>
    </>
  );
}

type Tab = "overview" | "you" | "setup" | "rules";

const Unsaved = () => (
  <>
    <span aria-hidden className="size-1.5 rounded-full bg-primary" />
    <span className="sr-only">not saved</span>
  </>
);

function RepositoryPane({
  item,
  projects,
  prefs,
  harnesses,
  panelTakesSecrets,
  tab,
  onTab,
  edits,
  onEdits,
}: {
  item: Item;
  projects: readonly Project[];
  prefs: PersonPrefs;
  harnesses: readonly Harness[];
  panelTakesSecrets: boolean;
  tab: Tab;
  onTab: (tab: Tab) => void;
  edits: Edits;
  onEdits: (change: (edits: Edits) => Edits) => void;
}) {
  const { row, mine, name, stats } = item;
  const manage = useCanIn("manage", row.project_id);
  const work = useCanIn("work", row.project_id);
  const saved = prefs.repos.find((r) => r.repo === row.repo);
  // The tab stays from one repository to the next, which may not have it for this viewer.
  const shown = (tab === "rules" && !manage) || (tab === "you" && !work) ? "overview" : tab;
  const panel = "flex flex-1 flex-col";
  return (
    <Pane
      title={name}
      closeHref={LIST}
      line={
        <>
          <a href={`https://github.com/${row.repo}`} target="_blank" rel="noreferrer" className="inline-flex max-w-full items-center gap-1 underline underline-offset-2 hover:text-foreground">
            <span className="min-w-0 truncate">{row.repo}</span>
            <ExternalLinkIcon className="size-3 shrink-0" />
          </a>
          {` · ${plural(stats?.open ?? 0, "open job", "open jobs")}`}
        </>
      }
    >
      <Tabs value={shown} onValueChange={(next) => onTab(next as Tab)} className="flex flex-1 flex-col">
        <TabsList aria-label={name} className="px-2.5">
          <TabsTab value="overview">Overview</TabsTab>
          {work && (
            <TabsTab value="you">
              For you
              {mineChanged(saved, edits) && <Unsaved />}
            </TabsTab>
          )}
          <TabsTab value="setup">Setup</TabsTab>
          {manage && (
            <TabsTab value="rules">
              Rules
              {rulesChanged(row, edits) && <Unsaved />}
            </TabsTab>
          )}
        </TabsList>
        <TabsPanel value="overview" className={cn(PANE_BODY, "gap-6")}>
          <Overview item={item} projects={projects} onSetup={() => onTab("setup")} />
        </TabsPanel>
        {work && (
          <TabsPanel value="you" className={panel}>
            <MyRepository
              row={row}
              mine={saved}
              isDefault={mine.is_default}
              ownDefault={mine.is_default && prefs.settings?.default_repo === row.repo}
              harnesses={harnesses}
              edits={edits.mine}
              onEdits={(change) => onEdits((now) => ({ ...now, mine: change(now.mine) }))}
            />
          </TabsPanel>
        )}
        <TabsPanel value="setup" className={cn(PANE_BODY, "gap-6")}>
          <RepositorySetup row={row} panelTakesSecrets={panelTakesSecrets} />
        </TabsPanel>
        {manage && (
          <TabsPanel value="rules" className={panel}>
            <TeamRules row={row} harnesses={harnesses} edits={edits.rules} onEdits={(change) => onEdits((now) => ({ ...now, rules: change(now.rules) }))} />
          </TabsPanel>
        )}
      </Tabs>
    </Pane>
  );
}

const SHOWN = {
  all: { label: "All", test: () => true },
  mine: { label: "I use", test: (r: Item) => !r.mine.hidden },
  problems: { label: "Needs a look", test: (r: Item) => r.problems.length > 0 },
  disabled: { label: "Disabled", test: (r: Item) => !r.row.enabled },
} as const;
type Shown = keyof typeof SHOWN;

const Tag = ({ children }: { children: ReactNode }) => (
  <Badge variant="outline" size="sm" className="shrink-0">
    {children}
  </Badge>
);

function Row({ item, open, cursor, onFocus }: { item: Item; open: boolean; cursor: boolean; onFocus: () => void }) {
  const { row, mine, name, stats, problems, project } = item;
  const state = row.onboarding_state;
  return (
    <ListRow id={row.repo} href={itemHref(row.repo)} open={open} cursor={cursor} onFocus={onFocus}>
      <span className={cn("min-w-0 flex-1 truncate font-medium", !row.enabled && "text-muted-foreground")}>{name}</span>
      {problems[0] ? (
        <span className="shrink-0 text-xs text-warning">
          {problems[0].label}
          {problems.length > 1 && ` +${problems.length - 1}`}
        </span>
      ) : (
        row.enabled && state && MOVING.includes(state) && <OnboardingBadge state={state} />
      )}
      {mine.is_default && <Tag>Default</Tag>}
      {row.is_default && !mine.is_default && <Tag>Factory default</Tag>}
      {!row.enabled && <Tag>Disabled</Tag>}
      <span className="hidden w-32 shrink-0 truncate text-xs text-muted-foreground @2xl:block">{project}</span>
      <span className="hidden w-40 shrink-0 truncate text-xs text-muted-foreground @4xl:block">{row.autonomy === "auto" ? AUTONOMY_LABELS.auto : `Merging: ${AUTONOMY_LABELS[row.autonomy].toLowerCase()}`}</span>
      <span className="w-14 shrink-0 text-right text-xs text-muted-foreground tabular-nums">{stats?.open ?? 0} open</span>
      <span className="hidden w-14 shrink-0 text-right text-xs text-muted-foreground tabular-nums @2xl:block">{stats?.lastAt ? <ShortTime date={stats.lastAt} /> : "no jobs"}</span>
    </ListRow>
  );
}

/** The repositories the viewer sees, and the picked one beside them. */
export function Repositories({
  registry,
  projects,
  stats,
  machines,
  prefs,
  selected,
  panelTakesSecrets,
}: {
  registry: readonly RepoSettingsRow[];
  /** The projects the viewer sees, and whether they run them. */
  projects: readonly Project[];
  stats: readonly RepoStats[];
  machines: Feed<MachineRow>;
  /** What the viewer set for their own jobs. */
  prefs: PersonPrefs;
  selected: string | undefined;
  /** The panel holds a Modal token, so it takes secret values itself. */
  panelTakesSecrets: boolean;
}) {
  useOnboardingRefresh(registry);
  const { rows: live, status } = useFeed(machines, "/api/live/machines");
  const now = useNow(CLOCK_TICK_MS);
  const lead = useCan("lead");
  const admin = useCan("admin");
  const [search, setSearch] = useState("");
  const [shown, setShown] = useState<Shown>("all");
  const [tab, setTab] = useState<Tab>("overview");
  const [edits, setEdits] = useState<Readonly<Record<string, Edits>>>({});

  const harnesses = useMemo(() => (reportedHarnesses(live, now ?? 0) ?? []).filter((h) => h.enabled), [live, now]);
  const items = useMemo(() => {
    const mine = personalRegistry(registry, prefs);
    return registry
      .map((row, i): Item => {
        const places = placesOf(live, now ?? 0, row);
        return {
          row,
          mine: mine[i]!,
          name: displayName(row),
          stats: stats.find((s) => s.repo === row.repo),
          places,
          // Before the browser's clock is read nothing is known to be offline.
          problems: now === null ? [] : repositoryProblems(row, places.machines.length + Number(places.cloud)),
          project: projects.find((p) => p.id === row.project_id)?.name,
        };
      })
      .sort((a, b) => a.name.localeCompare(b.name, "en"));
  }, [registry, projects, prefs, stats, live, now]);
  useUnsaved("Repositories", () =>
    items.some(({ row }) => {
      const made = edits[row.repo];
      return made !== undefined && (mineChanged(prefs.repos.find((r) => r.repo === row.repo), made) || rulesChanged(row, made));
    }),
  );
  const item = items.find((r) => r.row.repo === selected);
  const listRef = useRef<HTMLDivElement>(null);
  const [cursor, setCursor] = useState<string | null>(item?.row.repo ?? null);
  useRowKeys(listRef, { cursor, setCursor, hrefOf: itemHref, closeHref: item ? LIST : null });

  const text = search.trim().toLowerCase();
  const matches = ({ row, name, project, places }: Item) => [row.repo, name, project ?? "", ...places.machines.map((m) => m.name)].some((s) => s.toLowerCase().includes(text));
  const rows = items.filter((r) => SHOWN[shown].test(r) && matches(r));

  return (
    <>
      <PanelHeader title="Repositories" actions={lead && <AddRepository projects={projects.filter((p) => p.runs)} />} />
      <ListPage
        open={item !== undefined}
        bar={
          items.length > 0 && (
            <ListBar
              search={search}
              onSearch={setSearch}
              label="Search repositories"
              placeholder="Search repositories, projects or machines"
              filters={(Object.keys(SHOWN) as Shown[]).map((key) => ({ key, label: SHOWN[key].label, count: items.filter(SHOWN[key].test).length }))}
              shown={shown}
              onShown={setShown}
            />
          )
        }
        list={
          <div ref={listRef} className="@container min-h-0 flex-1 overflow-y-auto">
            <ul aria-label="Repositories">
              {rows.map((r) => (
                <Row key={r.row.repo} item={r} open={r === item} cursor={cursor === r.row.repo} onFocus={() => setCursor(r.row.repo)} />
              ))}
            </ul>
            {items.length === 0 ? (
              <div className="p-5">
                <Empty className="border">
                  <EmptyHeader>
                    <EmptyTitle>{admin ? "No repository is registered yet" : "No repositories in your projects yet"}</EmptyTitle>
                    <EmptyDescription>
                      {admin
                        ? "Add one the GitHub App can reach, or start a runner: it registers the checkouts in its config, and the first one becomes the default."
                        : lead
                          ? "Add one the GitHub App can reach, or ask an admin to put one in your project."
                          : "Ask an owner of the project to add one."}
                    </EmptyDescription>
                  </EmptyHeader>
                </Empty>
              </div>
            ) : (
              rows.length === 0 && (
                <NoMatch
                  onReset={() => {
                    setSearch("");
                    setShown("all");
                  }}
                >
                  No repository matches.
                </NoMatch>
              )
            )}
          </div>
        }
        pane={
          item && (
            <RepositoryPane
              key={item.row.repo}
              item={item}
              projects={projects}
              prefs={prefs}
              harnesses={harnesses}
              panelTakesSecrets={panelTakesSecrets}
              tab={tab}
              onTab={setTab}
              edits={edits[item.row.repo] ?? NO_EDITS}
              onEdits={(change) => setEdits((all) => ({ ...all, [item.row.repo]: change(all[item.row.repo] ?? NO_EDITS) }))}
            />
          )
        }
      />
      <PanelFooter status={status} summary={`${plural(items.length, "repository", "repositories")}, ${items.filter((r) => r.row.enabled).length} taking new jobs`} keys={LIST_KEYS} />
    </>
  );
}
