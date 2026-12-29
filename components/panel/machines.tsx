"use client";

import { ChevronDownIcon, ChevronRightIcon, FolderGit2Icon, FolderIcon, MinusIcon, PlusIcon } from "lucide-react";
import { useRef, useState, type ReactNode } from "react";
import { claimMachine, releaseMachine, setMachineJobs, shareMachine, shareWithProject } from "@/app/actions/personal";
import { Button } from "@/components/ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "@/components/ui/menu";
import type { MachineRow } from "@/db/schema";
import { isOnline, isUninstalled, MAX_MACHINE_JOBS, parseHeartbeat, parseInventory, uninstallAsked, UNKNOWN, type Inventory, type Known } from "@/lib/machine";
import type { WaitingMachine } from "@/lib/machine-requests";
import { cn } from "@/lib/utils";
import { useAccess, useCan } from "./access";
import { AddMachine, ConnectMachine } from "./add-machine";
import { CopyButton } from "./commands";
import { Fact, Facts, ListBar, ListPage, ListRow, NoMatch, Pane, PANE_BODY, plural, Section } from "./list-page";
import { MachineKey } from "./machine-key";
import { machineProblems, neverStarted, type Problem } from "./machine-problems";
import { MachineUninstall, type UninstallState } from "./machine-uninstall";
import { PanelFooter, PanelHeader } from "./panel-header";
import { ConfirmButton, useTeamAction } from "./people";
import { useRowKeys } from "./row-keys";
import { useFeed, type Feed } from "./sealed";
import { useNow } from "./time";

const CLOCK_TICK_MS = 30_000;
/** A few quick presses are saved as one change. */
const SAVE_AFTER_MS = 600;
const MEMORY_HIGH = 0.75;
const GIB = 1024 ** 3;

const LIST = "/machines";
const itemHref = (id: string) => `${LIST}?${new URLSearchParams({ machine: id })}`;

const gb = (bytes: number) => `${(bytes / GIB).toFixed(bytes >= 100 * GIB ? 0 : 1)} GB`;

function ago(ms: number) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 90) return `${s} s ago`;
  const min = Math.round(s / 60);
  if (min < 90) return `${min} min ago`;
  const h = Math.round(min / 60);
  return h < 36 ? `${h} h ago` : `${Math.round(h / 24)} days ago`;
}

const known = <T,>(value: Known<T> | null | undefined): T | null => (value === null || value === undefined || value === UNKNOWN ? null : (value as T));

/** Its jobs and how many it may run: what the page saved, else what its runner reports from its config. Null until one is known. */
function jobsOf(machine: MachineRow): { inFlight: number; max: number } | null {
  const reported = known(parseHeartbeat(machine.heartbeat)?.capacity);
  const max = machine.max_jobs ?? reported?.max;
  return max === undefined ? null : { inFlight: reported?.inFlight ?? 0, max };
}

/** A project the viewer runs, so they can share a machine with it. */
export type ShareTarget = { id: string; name: string };

/** A machine as the list and its pane show it. */
type Item = {
  machine: MachineRow;
  keyed: boolean;
  /** Null until the browser's clock is read. */
  online: boolean | null;
  uninstall: UninstallState;
  seen: string;
  problems: Problem[];
  whose: "mine" | "everyone" | "project" | "new";
  /** Whose it is, in a word or by the project's name. */
  who: string;
};

/** One resource as a bar: how full it is, with the numbers beside the label. */
function Meter({ label, value, used }: { label: string; value: string | null; used: number | null }) {
  const pct = used === null ? null : Math.min(100, Math.max(0, Math.round(used * 100)));
  const tone = pct === null ? "" : pct >= 90 ? "bg-destructive" : pct >= 75 ? "bg-warning" : "bg-foreground/70";
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <div className="flex items-baseline justify-between gap-2 text-sm">
        <span className="text-muted-foreground">{label}</span>
        <span className={cn("truncate tabular-nums", value === null && "text-muted-foreground")}>{value ?? "unknown"}</span>
      </div>
      <div className="h-1 overflow-hidden rounded-full bg-muted" role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct ?? undefined} aria-valuetext={value ?? "unknown"}>
        {pct !== null && <div className={cn("h-full rounded-full", tone)} style={{ width: `${pct}%` }} />}
      </div>
    </div>
  );
}

function Load({ machine }: { machine: MachineRow }) {
  const heartbeat = parseHeartbeat(machine.heartbeat);
  const cpu = known(heartbeat?.cpu);
  const memory = known(heartbeat?.memory);
  const disk = known(heartbeat?.disk);
  const jobs = known(heartbeat?.capacity) && jobsOf(machine);
  return (
    <div className="grid grid-cols-2 gap-x-5 gap-y-4">
      <Meter label="Jobs" value={jobs && `${jobs.inFlight} of ${jobs.max}`} used={jobs && jobs.inFlight / jobs.max} />
      <Meter label="CPU" value={cpu && `${cpu.load1.toFixed(1)} of ${plural(cpu.cores, "core", "cores")}`} used={cpu && cpu.load1 / cpu.cores} />
      <Meter label="Memory" value={memory && `${gb(memory.usedBytes).replace(" GB", "")} of ${gb(memory.totalBytes)}`} used={memory && memory.usedBytes / memory.totalBytes} />
      <Meter label="Disk" value={disk && `${gb(disk.freeBytes)} free`} used={disk && 1 - disk.freeBytes / disk.totalBytes} />
    </div>
  );
}

function PathRow({ icon, title, path, aside }: { icon: ReactNode; title: string; path: string; aside?: ReactNode }) {
  return (
    <li className="flex min-w-0 items-center gap-2.5 px-3 py-2 text-sm">
      <span className="shrink-0 text-muted-foreground [&_svg]:size-4">{icon}</span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate">{title}</span>
        <span className="truncate font-mono text-xs text-muted-foreground" title={path}>
          {path}
        </span>
      </span>
      {aside}
    </li>
  );
}

/** The factory's checkouts on this machine, then the rest of its T3 projects, folded: they have nothing to do with the factory. */
function Repositories({ inventory }: { inventory: Inventory | null }) {
  if (!inventory) return <p className="text-sm text-muted-foreground">Its runner has not reported its repositories yet.</p>;
  const projects = inventory.projects.source === UNKNOWN ? null : inventory.projects.items;
  const inT3 = new Set(projects?.map((p) => p.path));
  const repoPaths = new Set(inventory.repos.map((r) => r.path));
  const others = projects?.filter((p) => !repoPaths.has(p.path)) ?? [];
  return (
    <div className="divide-y rounded-lg border">
      {inventory.repos.length > 0 ? (
        <ul aria-label="Repositories" className="divide-y">
          {inventory.repos.map((r) => (
            <PathRow
              key={r.path}
              icon={<FolderGit2Icon />}
              title={known(r.origin) ?? "origin unknown"}
              path={r.path}
              // When T3's projects could not be read, nothing is known to be missing from it.
              aside={projects && !inT3.has(r.path) && <span className="shrink-0 text-xs text-warning">Not in T3</span>}
            />
          ))}
        </ul>
      ) : (
        <p className="px-3 py-2 text-sm text-muted-foreground">It has none to work in.</p>
      )}
      {projects === null && <p className="px-3 py-2 text-sm text-muted-foreground">Its runner could not read T3&apos;s projects.</p>}
      {others.length > 0 && (
        <details className="group">
          <summary className="flex cursor-pointer list-none items-center gap-1.5 rounded-lg px-3 py-2 text-sm text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset [&::-webkit-details-marker]:hidden">
            <ChevronRightIcon className="size-3.5 transition-transform group-open:rotate-90" />
            {plural(others.length, "other T3 project", "other T3 projects")}
          </summary>
          <ul aria-label="Other T3 projects" className="divide-y border-t">
            {others.map((p) => (
              <PathRow key={p.path} icon={<FolderIcon />} title={p.title} path={p.path} />
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}

function runsText({ machine, whose, who }: Item, me: string): { title: string; line: string } {
  switch (whose) {
    case "mine":
      return { title: "Your jobs", line: "Only you see it." };
    case "everyone":
      return { title: "Everyone's jobs", line: "Those of anyone without a machine of their own." };
    case "project":
      return { title: `Jobs in ${who}`, line: `Those of anyone there without a machine of their own.${machine.lent_by === me ? " You shared it." : ""}` };
    case "new":
      return { title: "Not set up yet", line: "Say whose it is, so it runs their jobs. Until then only admins see it." };
    default: {
      const never: never = whose;
      throw new Error(`unknown machine owner ${String(never)}`);
    }
  }
}

/** What the number of jobs at once means right now. */
function limitNote({ machine, online }: Item, inFlight: number, max: number): { text: string; warn?: boolean } {
  if (online === null) return { text: " " };
  if (!online) return { text: "Used once it is back online." };
  if (inFlight > max) return { text: `The ${inFlight} running now finish. New ones wait until fewer than ${max} run.` };
  const memory = known(parseHeartbeat(machine.heartbeat)?.memory);
  const used = memory ? memory.usedBytes / memory.totalBytes : 0;
  if (used >= MEMORY_HIGH) return { text: `Memory is ${Math.round(used * 100)}% used. More jobs may slow it down.`, warn: true };
  if (inFlight === max) return { text: `${max === 1 ? "It is" : `All ${max} are`} in use. New jobs wait.` };
  return { text: `${inFlight === 0 ? "None" : inFlight} running now.` };
}

/** How many jobs the machine runs at once, for whoever manages it to change; saved as it is pressed. */
function JobsAtOnce({ item, jobs, manages }: { item: Item; jobs: { inFlight: number; max: number }; manages: boolean }) {
  const { id } = item.machine;
  const { run } = useTeamAction();
  /** Pressed but not yet in the live row. */
  const [picked, setPicked] = useState<number | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const sent = useRef<number | null>(null);
  if (picked === jobs.max) setPicked(null);
  const max = picked ?? jobs.max;
  const step = (by: number) => {
    const next = Math.min(MAX_MACHINE_JOBS, Math.max(1, max + by));
    setPicked(next);
    clearTimeout(timer.current);
    // Back where it was, there is nothing to save, unless the row doesn't show the last save yet.
    if (next === jobs.max && (sent.current === null || sent.current === next)) return;
    timer.current = setTimeout(() => {
      sent.current = next;
      run(async () => {
        const outcome = await setMachineJobs(id, next).catch((e: unknown) => ({ ok: false as const, message: e instanceof Error ? e.message : String(e) }));
        if (!outcome.ok) {
          sent.current = null;
          setPicked(null);
        }
        return outcome;
      });
    }, SAVE_AFTER_MS);
  };
  const note = limitNote(item, jobs.inFlight, max);
  return (
    <div className="flex items-center gap-3 p-3">
      <div className="min-w-0 flex-1 text-sm">
        <p className="font-medium">Jobs at once</p>
        <p className={cn("text-pretty", note.warn ? "text-warning" : "text-muted-foreground")}>{note.text}</p>
      </div>
      {manages ? (
        <div role="group" aria-label="Jobs at once" className="flex shrink-0 items-center rounded-lg border">
          <Button variant="ghost" size="icon-sm" aria-label="Fewer jobs at once" disabled={max <= 1} onClick={() => step(-1)}>
            <MinusIcon />
          </Button>
          <output className="min-w-8 text-center text-sm font-medium tabular-nums">{max}</output>
          <Button variant="ghost" size="icon-sm" aria-label="More jobs at once" disabled={max >= MAX_MACHINE_JOBS} onClick={() => step(1)}>
            <PlusIcon />
          </Button>
        </div>
      ) : (
        <span className="shrink-0 text-sm font-medium tabular-nums">{max}</span>
      )}
    </div>
  );
}

/** Whose jobs the machine runs and how many at once, and what the viewer may change about that. The server checks again. */
function Runs({ item, me, projects, manages }: { item: Item; me: string; projects: readonly ShareTarget[]; manages: boolean }) {
  const { machine, whose } = item;
  const { id, name } = machine;
  const mayWork = useCan("work");
  const admin = useCan("admin");
  const { pending, run } = useTeamAction();
  const { title, line } = runsText(item, me);
  const jobs = jobsOf(machine);
  const waiting = "Waiting jobs that picked it no longer wait for it.";
  const actions = [
    mayWork && whose === "new" && (
      <Button key="claim" variant="outline" size="sm" disabled={pending} onClick={() => run(() => claimMachine(id))}>
        This is mine
      </Button>
    ),
    admin && whose === "new" && (
      <Button key="share" variant="outline" size="sm" disabled={pending} onClick={() => run(() => shareMachine(id, true))}>
        Share with everyone
      </Button>
    ),
    projects.length > 0 && (whose === "mine" || (admin && whose === "new")) && (
      <Menu key="project">
        <MenuTrigger render={<Button variant="outline" size="sm" disabled={pending} />}>
          Share with a project
          <ChevronDownIcon data-icon="inline-end" />
        </MenuTrigger>
        <MenuPopup align="start">
          {projects.map((project) => (
            <MenuItem key={project.id} onClick={() => run(() => shareWithProject(id, project.id))}>
              {project.name}
            </MenuItem>
          ))}
        </MenuPopup>
      </Menu>
    ),
    admin && whose === "everyone" && (
      <ConfirmButton
        key="unshare"
        label="Stop sharing"
        variant="outline"
        title={`Stop sharing ${name} with everyone?`}
        description={`It will be new again, for an admin to set up. ${waiting}`}
        action="Stop sharing"
        disabled={pending}
        onConfirm={() => run(() => shareMachine(id, false))}
      />
    ),
    projects.some((p) => p.id === machine.project) && (
      <ConfirmButton
        key="take-back"
        label="Stop sharing"
        variant="outline"
        title={`Stop sharing ${name} with ${item.who}?`}
        description={`${machine.lent_by === me ? "It will be yours again and run only your jobs." : "It will be new again, for an admin to set up."} ${waiting}`}
        action="Stop sharing"
        disabled={pending}
        onConfirm={() => run(() => shareWithProject(id, null))}
      />
    ),
    mayWork && whose === "mine" && (
      <ConfirmButton
        key="release"
        label="Give it up"
        variant="outline"
        title={`Give up ${name}?`}
        description={`It stops running your jobs and is new again, for an admin to share or anyone to take. ${waiting} To take it back later you need its ID: ${id}`}
        action="Give it up"
        disabled={pending}
        onConfirm={() => run(() => releaseMachine(id))}
      />
    ),
  ].filter(Boolean);
  return (
    <Section title="Runs">
      <div className="divide-y rounded-lg border">
        <div className="p-3">
          <p className="text-sm font-medium">{title}</p>
          <p className="text-sm text-pretty text-muted-foreground">{line}</p>
        </div>
        {actions.length > 0 && <div className="flex flex-wrap gap-2 p-3">{actions}</div>}
        {jobs && <JobsAtOnce item={item} jobs={jobs} manages={manages} />}
      </div>
    </Section>
  );
}

const stateWord = ({ online, uninstall }: Item) => (uninstall === "done" ? "Uninstalled" : online ? "Online" : "Offline");

function MachinePane({ item, me, projects }: { item: Item; me: string; projects: readonly ShareTarget[] }) {
  const { machine, keyed, online, uninstall, problems, whose } = item;
  const mayWork = useCan("work");
  const admin = useCan("admin");
  const manages = whose === "project" ? projects.some((p) => p.id === machine.project) : whose === "mine" ? mayWork : admin;
  const inventory = parseInventory(machine.inventory);
  const t3 = known(inventory?.t3);
  const started = !neverStarted(machine);
  return (
    <Pane title={machine.name} closeHref={LIST} line={!started ? "Never seen" : online === null ? " " : `${stateWord(item)}, last seen ${item.seen}`}>
      <div className={cn(PANE_BODY, "gap-6")}>
        {problems.length > 0 && (
          <ul aria-label="Needs a look" className="divide-y rounded-lg border border-warning/50">
            {problems.map((p) => (
              <li key={p.label} className="p-3 text-sm">
                <p className="break-words text-warning">{p.title}</p>
                <p className="text-pretty text-muted-foreground">{p.fix}</p>
              </li>
            ))}
          </ul>
        )}
        <Runs item={item} me={me} projects={projects} manages={manages} />
        {started && (
          <>
            <Section title={online === false ? "Load when last seen" : "Load"}>
              <div className={cn(online === false && "opacity-60")}>
                <Load machine={machine} />
              </div>
            </Section>
            <Section title="Repositories">
              <Repositories inventory={inventory} />
            </Section>
          </>
        )}
        {manages && (
          <Section title="Key">
            <div className="flex flex-wrap items-center gap-2 rounded-lg border p-3">
              <div className="min-w-0 flex-1 basis-40 text-sm">
                <p className={cn(!keyed && "text-warning")}>{keyed ? "Issued" : "None"}</p>
                <p className="text-muted-foreground">Its runner signs in with it.</p>
              </div>
              <MachineKey machine={machine} keyed={keyed} />
            </div>
          </Section>
        )}
        {manages && started && (
          <Section title="Runner">
            <MachineUninstall machine={machine} state={uninstall} online={online} inFlight={jobsOf(machine)?.inFlight ?? 0} />
          </Section>
        )}
        <Section title="Details">
          <Facts>
            {started && (
              <>
                <Fact label="T3">
                  {t3 ? (t3.up ? "Up" : "Down") : "unknown"}
                  {t3?.version && `, ${t3.version}`}
                </Fact>
                <Fact label="T3 Connect">{known(inventory?.connect) ?? "unknown"}</Fact>
                <Fact label="Runner">
                  <span className="font-mono text-xs">{known(inventory?.runnerSha)?.slice(0, 7) ?? "unknown"}</span>
                </Fact>
              </>
            )}
            <Fact label="ID">
              <span className="flex items-center gap-1">
                <span className="min-w-0 font-mono text-xs break-all">{machine.id}</span>
                <CopyButton label="machine ID" text={machine.id} />
              </span>
            </Fact>
          </Facts>
        </Section>
      </div>
    </Pane>
  );
}

const SHOWN = {
  all: { label: "All", test: () => true },
  mine: { label: "Yours", test: (m: Item) => m.whose === "mine" },
  shared: { label: "Shared", test: (m: Item) => m.whose === "everyone" || m.whose === "project" },
  new: { label: "New", test: (m: Item) => m.whose === "new" },
  problems: { label: "Needs a look", test: (m: Item) => m.problems.length > 0 },
} as const;
type Shown = keyof typeof SHOWN;

function Row({ item, open, cursor, onFocus }: { item: Item; open: boolean; cursor: boolean; onFocus: () => void }) {
  const { machine, online, problems, who } = item;
  const jobs = jobsOf(machine);
  return (
    <ListRow id={machine.id} href={itemHref(machine.id)} open={open} cursor={cursor} onFocus={onFocus}>
      <span className={cn("size-2 shrink-0 rounded-full", online === null ? "bg-faint" : online ? "bg-success" : "bg-muted-foreground/40")} aria-hidden />
      <span className="min-w-0 flex-1 truncate font-medium">{machine.name}</span>
      {online !== null && <span className={item.uninstall === "done" ? "shrink-0 text-xs text-muted-foreground" : "sr-only"}>{stateWord(item)}</span>}
      {problems[0] && (
        <span className="shrink-0 text-xs text-warning">
          {problems[0].label}
          {problems.length > 1 && ` +${problems.length - 1}`}
        </span>
      )}
      <span className="hidden w-40 shrink-0 truncate text-xs text-muted-foreground @2xl:block">{who}</span>
      <span className="w-18 shrink-0 text-right text-xs text-muted-foreground tabular-nums">{online && jobs && `${jobs.inFlight} of ${jobs.max} ${jobs.inFlight >= jobs.max ? "full" : "jobs"}`}</span>
      <span className="hidden w-20 shrink-0 text-right text-xs text-muted-foreground tabular-nums @2xl:block">{item.seen}</span>
    </ListRow>
  );
}

/** The viewer's machines and the shared ones, and the picked one beside them. `keyed` holds the ids of those that have a key; the page reads it again after a change. */
export function Machines({
  machines,
  keyed,
  me,
  projects,
  panelUrl,
  waiting,
  selected,
}: {
  machines: Feed<MachineRow>;
  keyed: readonly string[];
  me: string;
  projects: readonly ShareTarget[];
  panelUrl: string;
  /** The machine the opened link asks to let in: null when none waits with its code, undefined without such a link. */
  waiting: WaitingMachine | null | undefined;
  selected: string | undefined;
}) {
  const { rows: live, status } = useFeed(machines, "/api/live/machines");
  const mayWork = useCan("work");
  const admin = useCan("admin");
  const access = useAccess();
  const now = useNow(CLOCK_TICK_MS);
  const [search, setSearch] = useState("");
  const [shown, setShown] = useState<Shown>("all");

  const describe = (machine: MachineRow): Item => {
    const whose = machine.person === me ? "mine" : machine.project !== null ? "project" : machine.shared ? "everyone" : "new";
    const project = [...projects, ...(access?.projects ?? [])].find((p) => p.id === machine.project);
    return {
      machine,
      keyed: keyed.includes(machine.id),
      // One that said goodbye is gone at once, not when its last heartbeat gets old.
      online: now === null ? null : isOnline(machine.last_seen_at, now) && !isUninstalled(machine),
      uninstall: isUninstalled(machine) ? "done" : now !== null && uninstallAsked(machine, now) ? "asked" : null,
      seen: neverStarted(machine) ? "never" : now === null ? "" : ago(now - machine.last_seen_at.getTime()),
      problems: now === null ? [] : machineProblems(machine, keyed.includes(machine.id), now),
      whose,
      who: { mine: "Yours", everyone: "Everyone", new: "New", project: project?.name ?? "A project" }[whose],
    };
  };
  // By name, so a heartbeat never moves a row away from under the pointer.
  const items = live.map(describe).sort((a, b) => a.machine.name.localeCompare(b.machine.name, "en") || (a.machine.id < b.machine.id ? -1 : 1));
  const item = items.find((m) => m.machine.id === selected);
  const listRef = useRef<HTMLDivElement>(null);
  const [cursor, setCursor] = useState<string | null>(item?.machine.id ?? null);
  useRowKeys(listRef, { cursor, setCursor, hrefOf: itemHref, closeHref: item ? LIST : null });

  const text = search.trim().toLowerCase();
  const matches = ({ machine, who }: Item) =>
    [machine.name, machine.id, who, ...(parseInventory(machine.inventory)?.repos.map((r) => known(r.origin) ?? r.path) ?? [])].some((s) => s.toLowerCase().includes(text));
  const rows = items.filter((m) => SHOWN[shown].test(m) && matches(m));
  // Only admins see new machines.
  const filters = (Object.keys(SHOWN) as Shown[]).filter((key) => key !== "new" || admin);

  return (
    <>
      <PanelHeader title="Machines" actions={mayWork && <AddMachine panelUrl={panelUrl} />} />
      {mayWork && waiting !== undefined && <ConnectMachine waiting={waiting} />}
      <ListPage
        open={item !== undefined}
        bar={
          items.length > 0 && (
            <ListBar
              search={search}
              onSearch={setSearch}
              label="Search machines"
              placeholder="Search machines, projects or repositories"
              filters={filters.map((key) => ({ key, label: SHOWN[key].label, count: items.filter(SHOWN[key].test).length }))}
              shown={shown}
              onShown={setShown}
            />
          )
        }
        list={
          <div ref={listRef} className="@container min-h-0 flex-1 overflow-y-auto">
            <ul aria-label="Machines">
              {rows.map((m) => (
                <Row key={m.machine.id} item={m} open={m === item} cursor={cursor === m.machine.id} onFocus={() => setCursor(m.machine.id)} />
              ))}
            </ul>
            {items.length === 0 ? (
              <div className="p-5">
                <Empty className="border">
                  <EmptyHeader>
                    <EmptyTitle>No machines yet</EmptyTitle>
                    <EmptyDescription>Your own machines and the shared ones appear here.{mayWork && " Add machine shows how to set one up."}</EmptyDescription>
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
                  No machine matches.
                </NoMatch>
              )
            )}
          </div>
        }
        pane={item && <MachinePane key={item.machine.id} item={item} me={me} projects={projects} />}
      />
      <PanelFooter status={status} summary={`${plural(items.length, "machine", "machines")}${now === null ? "" : ` · ${items.filter((m) => m.online).length} online`}`} />
    </>
  );
}
