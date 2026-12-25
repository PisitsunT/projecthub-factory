"use client";

import { ChevronDownIcon, FolderGit2Icon, FolderIcon } from "lucide-react";
import { useState, useTransition, type ReactNode } from "react";
import { claimMachine, releaseMachine, shareMachine, shareWithProject } from "@/app/actions/personal";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "@/components/ui/menu";
import { toastManager } from "@/components/ui/toast";
import type { MachineRow } from "@/db/schema";
import {
  isOnline,
  parseHeartbeat,
  parseInventory,
  UNKNOWN,
  type Heartbeat,
  type Inventory,
  type Known,
} from "@/lib/machine";
import type { MachineOutcome } from "@/lib/machine-owner";
import { cn } from "@/lib/utils";
import { useAccess, useCan } from "./access";
import { AddMachine, type Setup } from "./add-machine";
import { MachineKey } from "./machine-key";
import { useFeed, type Feed } from "./sealed";
import { PanelFooter, PanelHeader } from "./panel-header";
import { Time, useNow } from "./time";

const CLOCK_TICK_MS = 30_000;
const GIB = 1024 ** 3;
/** Projects shown before the list folds; a Mac's T3 can hold dozens that have nothing to do with the factory. */
const PROJECTS_SHOWN = 5;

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

/** One resource as a bar: how full it is, with the numbers beside the label. */
function Meter({ label, value, detail, used }: { label: string; value: ReactNode; detail?: ReactNode; used: number | null }) {
  const pct = used === null ? null : Math.min(100, Math.max(0, Math.round(used * 100)));
  const tone = pct === null ? "" : pct >= 90 ? "bg-destructive" : pct >= 75 ? "bg-warning" : "bg-foreground/70";
  return (
    <div className="flex min-w-0 flex-col gap-2 rounded-lg border bg-card px-3.5 py-3">
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-xs text-muted-foreground">{label}</span>
        <span className="text-xs tabular-nums text-muted-foreground">{pct === null ? "" : `${pct}%`}</span>
      </div>
      <div className="truncate font-medium tabular-nums">{value}</div>
      <div className="h-1 overflow-hidden rounded-full bg-muted" role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct ?? undefined}>
        {pct !== null && <div className={cn("h-full rounded-full", tone)} style={{ width: `${pct}%` }} />}
      </div>
      {detail && <div className="truncate text-xs text-muted-foreground">{detail}</div>}
    </div>
  );
}

const unknownValue = <span className="text-muted-foreground">unknown</span>;

function Resources({ heartbeat }: { heartbeat: Heartbeat | null }) {
  const cpu = known(heartbeat?.cpu);
  const memory = known(heartbeat?.memory);
  const disk = known(heartbeat?.disk);
  const capacity = known(heartbeat?.capacity);
  return (
    <div className="grid grid-cols-2 gap-2 lg:grid-cols-4">
      <Meter
        label="Jobs"
        value={capacity ? `${capacity.inFlight} of ${capacity.max}` : unknownValue}
        detail={capacity && (capacity.inFlight >= capacity.max ? "Full; new jobs wait" : `${capacity.max - capacity.inFlight} free`)}
        used={capacity && capacity.inFlight / capacity.max}
      />
      <Meter
        label="CPU"
        value={cpu ? `load ${cpu.load1.toFixed(2)}` : unknownValue}
        detail={cpu && `${cpu.cores} cores`}
        used={cpu && cpu.load1 / cpu.cores}
      />
      <Meter
        label="Memory"
        value={memory ? gb(memory.usedBytes) : unknownValue}
        detail={memory && `of ${gb(memory.totalBytes)}`}
        used={memory && memory.usedBytes / memory.totalBytes}
      />
      <Meter
        label="Disk"
        value={disk ? `${gb(disk.freeBytes)} free` : unknownValue}
        detail={disk && `of ${gb(disk.totalBytes)}`}
        used={disk && 1 - disk.freeBytes / disk.totalBytes}
      />
    </div>
  );
}

const PROJECT_SOURCE: Record<string, string> = {
  sqlite: "from T3's state",
  probe: "probed with the t3 CLI",
  [UNKNOWN]: "unknown",
};

function ListSection({ title, note, children }: { title: string; note?: ReactNode; children: ReactNode }) {
  return (
    <section className="flex min-w-0 flex-col gap-2">
      <h3 className="flex items-baseline gap-2 text-xs font-medium text-muted-foreground">
        {title}
        {note && <span className="font-normal text-faint">{note}</span>}
      </h3>
      <ul className="flex flex-col divide-y rounded-lg border">{children}</ul>
    </section>
  );
}

function PathRow({ icon, title, path, aside }: { icon: ReactNode; title: ReactNode; path: string; aside?: ReactNode }) {
  return (
    <li className="flex min-w-0 items-center gap-2.5 px-3 py-2">
      <span className="shrink-0 text-muted-foreground [&_svg]:size-4">{icon}</span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate">{title}</span>
        <span className="truncate font-mono text-xs text-muted-foreground" title={path}>
          {path}
        </span>
      </span>
      {aside && <span className="shrink-0 text-xs text-muted-foreground">{aside}</span>}
    </li>
  );
}

/** The factory's checkouts on this machine, then the rest of its T3 projects, folded past a few. */
function Workspaces({ inventory }: { inventory: Inventory | null }) {
  const [expanded, setExpanded] = useState(false);
  if (!inventory) return <p className="text-muted-foreground">The runner has not reported its repos and T3 projects yet.</p>;
  // When T3's projects could not be read, nothing is known to be missing from it.
  const scanned = inventory.projects.source !== UNKNOWN;
  const projects = inventory.projects.source === UNKNOWN ? [] : inventory.projects.items;
  const projectPaths = new Set(projects.map((p) => p.path));
  const repoPaths = new Set(inventory.repos.map((r) => r.path));
  const others = projects.filter((p) => !repoPaths.has(p.path));
  const shown = expanded ? others : others.slice(0, PROJECTS_SHOWN);
  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <ListSection title="Factory repos" note={inventory.repos.length}>
        {inventory.repos.length === 0 && <li className="px-3 py-2 text-muted-foreground">No checkouts for the factory on this machine.</li>}
        {inventory.repos.map((r) => (
          <PathRow
            key={r.path}
            icon={<FolderGit2Icon />}
            title={<span className="font-mono text-[13px]">{known(r.origin) ?? "origin unknown"}</span>}
            path={r.path}
            aside={!scanned ? undefined : projectPaths.has(r.path) ? "T3 project" : <span className="text-warning">not in T3</span>}
          />
        ))}
      </ListSection>
      <ListSection title="Other T3 projects" note={inventory.projects.source === UNKNOWN ? "unknown" : `${others.length} · ${PROJECT_SOURCE[inventory.projects.source]}`}>
        {others.length === 0 && <li className="px-3 py-2 text-muted-foreground">{scanned ? "None" : "The runner could not read T3's projects."}</li>}
        {shown.map((p) => (
          <PathRow key={p.path} icon={<FolderIcon />} title={p.title} path={p.path} />
        ))}
        {others.length > PROJECTS_SHOWN && (
          <li>
            <button
              type="button"
              onClick={() => setExpanded((e) => !e)}
              aria-expanded={expanded}
              className="flex w-full items-center gap-1.5 px-3 py-2 text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
            >
              <ChevronDownIcon className={cn("size-3.5 transition-transform", expanded && "rotate-180")} />
              {expanded ? "Show fewer" : `Show ${others.length - PROJECTS_SHOWN} more`}
            </button>
          </li>
        )}
      </ListSection>
    </div>
  );
}

/** The facts that say whether the machine can take work, in one line under its name. */
function Facts({ machine, keyed, inventory }: { machine: MachineRow; keyed: boolean; inventory: Inventory | null }) {
  const t3 = known(inventory?.t3);
  const sha = known(inventory?.runnerSha);
  const connect = inventory ? known(inventory.connect) : null;
  return (
    <dl className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
      <div className="flex gap-1.5">
        <dt>T3</dt>
        <dd className={cn(t3 && !t3.up && "text-destructive")}>
          {t3 ? (t3.up ? "up" : "down") : "unknown"}
          {t3?.version && <span className="ms-1.5 font-mono text-faint">{t3.version}</span>}
        </dd>
      </div>
      <div className="flex gap-1.5">
        <dt>Connect</dt>
        <dd>{connect ?? "unknown"}</dd>
      </div>
      <div className="flex gap-1.5">
        <dt>Runner</dt>
        <dd className="font-mono">{sha ? sha.slice(0, 7) : "unknown"}</dd>
      </div>
      <div className="flex gap-1.5">
        <dt>Key</dt>
        <dd className={cn(!keyed && "text-warning")}>{keyed ? "issued" : "none"}</dd>
      </div>
      <div className="flex min-w-0 gap-1.5">
        <dt>ID</dt>
        <dd className="truncate font-mono text-faint">{machine.id}</dd>
      </div>
    </dl>
  );
}

/** A project the viewer runs, so they can share a machine with it. */
export type ShareTarget = { id: string; name: string };

function ownerText(machine: MachineRow, mine: boolean, project: string | undefined) {
  if (mine) return "Yours: runs your jobs";
  if (machine.project) return `Shared with ${project ?? "a project"}: runs its jobs of anyone without a machine`;
  return machine.shared ? "Shared: runs the jobs of anyone without a machine" : "New: not set up yet";
}

/** Whose the machine is, with what the viewer can do about it. The live feed brings the change back. */
function MachineOwner({ machine, keyed, me, projects }: { machine: MachineRow; keyed: boolean; me: string; projects: readonly ShareTarget[] }) {
  const mayWork = useCan("work");
  const admin = useCan("admin");
  const access = useAccess();
  const [pending, startTransition] = useTransition();
  const mine = machine.person === me;
  const isNew = machine.person === null && !machine.shared && machine.project === null;
  const mayShareIn = projects.length > 0 && (mine || (admin && isNew));
  const mayKey = machine.project !== null ? projects.some((p) => p.id === machine.project) : mine ? mayWork : admin;
  const name = [...projects, ...(access?.projects ?? [])].find((p) => p.id === machine.project)?.name;
  const run = (send: (id: string) => Promise<MachineOutcome>) =>
    startTransition(async () => {
      const outcome = await send(machine.id).catch((e: unknown): MachineOutcome => ({ ok: false, message: e instanceof Error ? e.message : String(e) }));
      toastManager.add({ type: outcome.ok ? "success" : "error", title: outcome.message });
    });
  return (
    <span className="ml-auto flex flex-wrap items-center justify-end gap-2">
      <Badge variant={mine ? "secondary" : "outline"} className="rounded-md font-normal">
        {ownerText(machine, mine, name)}
      </Badge>
      {mayWork && isNew && (
        <Button variant="outline" size="sm" disabled={pending} onClick={() => run(claimMachine)}>
          This is mine
        </Button>
      )}
      {admin && isNew && (
        <Button variant="outline" size="sm" disabled={pending} onClick={() => run((id) => shareMachine(id, true))}>
          Share with everyone
        </Button>
      )}
      {mayShareIn && (
        <Menu>
          <MenuTrigger render={<Button variant="outline" size="sm" disabled={pending} />}>
            Share with a project
            <ChevronDownIcon data-icon="inline-end" />
          </MenuTrigger>
          <MenuPopup align="end">
            {projects.map((project) => (
              <MenuItem key={project.id} onClick={() => run((id) => shareWithProject(id, project.id))}>
                {project.name}
              </MenuItem>
            ))}
          </MenuPopup>
        </Menu>
      )}
      {projects.some((p) => p.id === machine.project) && (
        <Button variant="ghost" size="sm" disabled={pending} onClick={() => run((id) => shareWithProject(id, null))}>
          Stop sharing
        </Button>
      )}
      {admin && machine.shared && (
        <Button variant="ghost" size="sm" disabled={pending} onClick={() => run((id) => shareMachine(id, false))}>
          Stop sharing
        </Button>
      )}
      {mayWork && mine && (
        <Button variant="ghost" size="sm" disabled={pending} onClick={() => run(releaseMachine)}>
          Release
        </Button>
      )}
      {mayKey && <MachineKey machine={machine} keyed={keyed} />}
</span>
  );
}

function MachineSection({ machine, keyed, me, projects, now }: { machine: MachineRow; keyed: boolean; me: string; projects: readonly ShareTarget[]; now: number | null }) {
  const heartbeat = parseHeartbeat(machine.heartbeat);
  const inventory = parseInventory(machine.inventory);
  const online = now === null ? null : isOnline(machine.last_seen_at, now);
  return (
    <section aria-label={machine.name} className="flex flex-col gap-4 py-6 first:pt-0 last:pb-0">
      <header className="flex flex-col gap-1.5">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <span
            className={cn("size-2 shrink-0 rounded-full", online === null ? "bg-faint" : online ? "bg-success" : "bg-muted-foreground/40")}
            aria-hidden
          />
          <h3 className="text-base font-semibold">{machine.name}</h3>
          {online !== null && (
            <Badge variant="outline" className={cn("rounded-md font-normal", online ? "text-success" : "text-muted-foreground")}>
              {online ? "Online" : "Offline"}
            </Badge>
          )}
          {machine.last_seen_at.getTime() === 0 ? (
            <span className="text-xs text-muted-foreground">Its runner has not started yet</span>
          ) : (
            <span className="text-xs text-muted-foreground">
              Last heartbeat <Time date={machine.last_seen_at} />
              {now !== null && ` · ${ago(now - machine.last_seen_at.getTime())}`}
            </span>
          )}
          <MachineOwner machine={machine} keyed={keyed} me={me} projects={projects} />
        </div>
        <Facts machine={machine} keyed={keyed} inventory={inventory} />
      </header>
      {/* An offline machine's numbers are its last heartbeat's, so they fade. */}
      <div className={cn(online === false && "opacity-60")}>
        <Resources heartbeat={heartbeat} />
      </div>
      <Workspaces inventory={inventory} />
    </section>
  );
}

/** `keyed` holds the ids of the machines that have a key; the page reads it again after a change. */
export function Machines({
  machines,
  keyed,
  me,
  projects,
  setup,
}: {
  machines: Feed<MachineRow>;
  keyed: readonly string[];
  me: string;
  projects: readonly ShareTarget[];
  setup: Setup;
}) {
  const { rows, status } = useFeed(machines, "/api/live/machines");
  const mayWork = useCan("work");
  const now = useNow(CLOCK_TICK_MS);
  const onlineMachines =
    now === null ? null : rows.filter((m) => isOnline(m.last_seen_at, now)).length;
  // Online machines first, then the most recently seen.
  const sorted =
    now === null
      ? rows
      : [...rows].sort(
          (a, b) =>
            Number(isOnline(b.last_seen_at, now)) - Number(isOnline(a.last_seen_at, now)) || b.last_seen_at.getTime() - a.last_seen_at.getTime(),
        );
  const groups = [
    { title: "Yours", of: sorted.filter((m) => m.person === me) },
    { title: "Shared with everyone", of: sorted.filter((m) => m.shared) },
    { title: "Shared with a project", of: sorted.filter((m) => m.project !== null) },
    { title: "New", of: sorted.filter((m) => m.person === null && !m.shared && m.project === null) },
  ].filter(({ of }) => of.length > 0);

  return (
    <>
      <PanelHeader title="Machines" actions={mayWork && <AddMachine setup={setup} />} />
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-6xl p-4 md:p-6">
          {rows.length === 0 ? (
            <Empty className="border">
              <EmptyHeader>
                <EmptyTitle>No machines yet</EmptyTitle>
                <EmptyDescription>Your own machines and the shared ones appear here.{mayWork && " Add machine shows how to set one up."}</EmptyDescription>
              </EmptyHeader>
            </Empty>
          ) : (
            <div className="flex flex-col gap-10">
              {groups.map(({ title, of }) => (
                <section key={title} aria-label={title}>
                  <h2 className="mb-4 text-sm font-medium text-muted-foreground">
                    {title} <span className="tabular-nums">{of.length}</span>
                  </h2>
                  <div className="flex flex-col divide-y">
                    {of.map((machine) => (
                      <MachineSection key={machine.id} machine={machine} keyed={keyed.includes(machine.id)} me={me} projects={projects} now={now} />
                    ))}
                  </div>
                </section>
              ))}
            </div>
          )}
        </div>
      </div>
      <PanelFooter
        status={status}
        summary={`${rows.length} ${rows.length === 1 ? "machine" : "machines"}${onlineMachines === null ? "" : ` · ${onlineMachines} online`}`}
      />
    </>
  );
}
