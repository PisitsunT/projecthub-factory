"use client";

import { ArchiveIcon, PlusIcon } from "lucide-react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { startTransition, Suspense, use, useMemo, useOptimistic, useState, useSyncExternalStore, type ComponentProps } from "react";
import { Button } from "@/components/ui/button";
import type { AgentRow, AuditRow, EventRow, JobEvidenceRow, JobRow, MachineRow, RepoSettingsRow, RunRow, TaskRow } from "@/db/schema";
import { useCan, useMe } from "./access";
import { Board, type PickedGroup } from "./board";
import { groupOf, type Group } from "./board-columns";
import { panelCards, prNumberOf, type BoardCard } from "./cards";
import { splitArchived } from "@/lib/archive";
import { sandboxState } from "@/lib/execution";
import { attemptBranch } from "@/lib/factory";
import { inboxItems } from "@/lib/inbox";
import { reportedHarnesses } from "@/lib/machine";
import type { Person } from "@/lib/people";
import { inFilter } from "@/lib/repo-filter";
import { taskRepo, unclaimedTasks } from "@/lib/tasks";
import { cn } from "@/lib/utils";
import { formatUsd, groupBy, spendOf } from "./format";
import { Inbox } from "./inbox";
import { useEscapeToSidePanel, useFullView } from "./full-view";
import { JobList } from "./job-list";
import { INBOX_MINE_COOKIE, isMine, JOB_VIEW_COOKIE, jobsHref, matches, MINE_COOKIE, taskHref, type JobView } from "./job-view";
import { ListBar, NoMatch, plural } from "./list-page";
import { NewJobLink, NewJobPane, useNewJob } from "./new-job";
import { OtherActivity } from "./other-activity";
import { RunDetail } from "./run-detail";
import { DetailSkeleton } from "./skeletons";
import { useFeed, type Feed } from "./sealed";
import { PanelFooter, PanelHeader, type KeyHint } from "./panel-header";
import { offeredFilter, rememberRepoFilter, RepoSelect, repoOptions, useRepoFilter, useRepoLabels, type ProjectName } from "./repo-filter";
import { StatsStrip } from "./stats-strip";
import { PaneControls, TaskPane, type TaskFeeds } from "./task-detail";
import { useAfterHydration } from "./time";

export type DetailProps = {
  sessionId: string;
  agents: Feed<AgentRow>;
  events: Feed<EventRow>;
  stages: Feed<EventRow>;
  stagesPath: string;
  /** Present when the run belongs to a job. */
  audit: { feed: Feed<AuditRow>; path: string } | undefined;
  /** The job's evidence per commit; present when the run belongs to a job. */
  evidence: { feed: Feed<JobEvidenceRow>; path: string } | undefined;
};

/** The open run: its id right away, its feeds once they load. */
export type OpenRun = { sessionId: string; data: Promise<DetailProps> };

/** The open Board task, the same way. */
export type OpenTask = { id: string; key: string; data: Promise<TaskFeeds> };

type LoadedDetailProps = Omit<ComponentProps<typeof RunDetail>, "agents" | "events" | "stages" | "stagesPath" | "audit" | "evidence"> & {
  data: Promise<DetailProps>;
};

/** Suspends until the run's feeds arrive, so the page around it never waits for them. */
function LoadedRunDetail({ data, ...props }: LoadedDetailProps) {
  const { agents, events, stages, stagesPath, audit, evidence } = use(data);
  return <RunDetail {...props} agents={agents} events={events} stages={stages} stagesPath={stagesPath} audit={audit} evidence={evidence} />;
}

export type PanelView = "inbox" | "jobs" | "activity";

/** What the jobs page and the inbox need of each registered repo. */
export type PanelRepo = Pick<RepoSettingsRow, "repo" | "display_name" | "enabled" | "is_default" | "project_id"> & { hidden?: boolean };

const LIST_KEYS: readonly KeyHint[] = [
  { keys: ["J", "K"], label: "move" },
  { keys: ["↵"], label: "open" },
  { keys: ["Esc"], label: "close" },
];

/** Beside the inbox's list an item is always open, so there is nothing to close. */
const INBOX_KEYS = LIST_KEYS.slice(0, 2);

const BOARD_KEYS: readonly KeyHint[] = [{ keys: ["H", "J", "K", "L"], label: "move" }, ...LIST_KEYS.slice(1)];

const FULL_VIEW_KEYS: readonly KeyHint[] = [{ keys: ["Esc"], label: "side panel" }];

function viewMeta(view: PanelView) {
  switch (view) {
    case "inbox":
      return { title: "Inbox", job: false };
    case "jobs":
      return { title: "Jobs", job: true };
    case "activity":
      return { title: "Other activity", job: false };
    default: {
      const never: never = view;
      throw new Error(`unknown view ${String(never)}`);
    }
  }
}

/** How much the jobs page shows and what it cost today: the whole cost of each run that did something today. */
function JobsSummary({
  cards,
  tasks,
  agentsBySession,
  startOfToday,
}: {
  cards: readonly BoardCard[];
  tasks: readonly TaskRow[];
  agentsBySession: Map<string, AgentRow[]>;
  startOfToday: number;
}) {
  const working = cards.filter((c) => groupOf(c) === "working").length + tasks.filter((t) => t.status !== "backlog").length;
  const today = cards.flatMap((c) => c.runs).filter((r) => r.last_event_at.getTime() >= startOfToday);
  return (
    <>
      {plural(cards.length + tasks.length, "job", "jobs")}, {working} working
      {/* The server doesn't know when the viewer's day starts. */}
      {startOfToday > 0 && <span title="The whole cost of the runs that did something today"> · {formatUsd(spendOf(today, agentsBySession))} today</span>}
    </>
  );
}

function footerSummary(view: Exclude<PanelView, "jobs">, counts: { sessions: number; inbox: number }) {
  switch (view) {
    case "inbox":
      return counts.inbox === 0 ? "Nothing waiting" : `${plural(counts.inbox, "item", "items")} waiting on you`;
    case "activity":
      return plural(counts.sessions, "session", "sessions");
    default: {
      const never: never = view;
      throw new Error(`unknown view ${String(never)}`);
    }
  }
}

/** Where closing the run detail goes: the same page, in the same layout. */
function closeHref(view: PanelView, jobView: JobView, archived: boolean) {
  switch (view) {
    case "inbox":
      return "/inbox";
    case "jobs":
      return jobsHref(jobView, undefined, archived);
    case "activity":
      return "/activity";
    default: {
      const never: never = view;
      throw new Error(`unknown view ${String(never)}`);
    }
  }
}

const WIDE = "(min-width: 64rem)";

/** Whether the page is at Tailwind's lg or wider; the server assumes it is. */
function useWide() {
  return useSyncExternalStore(
    (notify) => {
      window.addEventListener("resize", notify);
      return () => window.removeEventListener("resize", notify);
    },
    () => window.matchMedia(WIDE).matches,
    () => true,
  );
}

/** The jobs page's board or list. Switching keeps the page mounted, so the live feeds stay subscribed. */
function useJobView(current: JobView) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const [jobView, setOptimistic] = useOptimistic(current);
  const switchTo = (next: JobView) => {
    document.cookie = `${JOB_VIEW_COOKIE}=${next}; path=/; max-age=${60 * 60 * 24 * 365}`;
    const params = new URLSearchParams(searchParams);
    params.set("view", next);
    startTransition(() => {
      setOptimistic(next);
      router.replace(`/?${params}`, { scroll: false });
    });
  };
  return [jobView, switchTo] as const;
}

/**
 * What the board was asked to show. Held by the page, since the board unmounts in the list, in full
 * view and below lg.
 * Adapted from ski043/marshal-factory-v2 (MIT), see LICENSES/marshal-factory-v2.txt.
 */
function useBoardChoices(opened: string | undefined) {
  const [allDone, setAllDone] = useState(false);
  const [picked, setPicked] = useState<PickedGroup | null>(null);
  return { allDone, onAllDone: () => setAllDone(true), picked, onPick: (group: Group) => setPicked({ group, opened }) };
}

type Whose = "all" | "mine";

/** Whose jobs the page shows, remembered in `cookie` for the next visit. */
function useWhose(current: boolean, cookie: string) {
  const [whose, setWhose] = useState<Whose>(current ? "mine" : "all");
  const pick = (next: Whose) => {
    document.cookie = `${cookie}=${next === "mine" ? "1" : "0"}; path=/; max-age=${60 * 60 * 24 * 365}`;
    setWhose(next);
  };
  return [whose, pick] as const;
}

export function LivePanel({
  view,
  jobView: currentJobView,
  mine,
  repo: currentRepo,
  archived,
  registry,
  people,
  projects,
  jobs,
  tasks,
  runs,
  agents,
  machines,
  detail: loadedRun,
  openTask: loadedTask,
}: {
  view: PanelView;
  /** The jobs page's layout, from ?view or the remembered one. */
  jobView: JobView;
  /** Whether the jobs page, or the inbox, was last left showing only the viewer's own. */
  mine: boolean;
  /** The repo or project the jobs page and the inbox show, from ?repo or the remembered one; null shows all. */
  repo: string | null;
  /** The jobs page shows the archive, from ?archived=1. */
  archived: boolean;
  registry: readonly PanelRepo[];
  /** Whom a task can be assigned to, and in which projects. */
  people: readonly Person[];
  /** The projects the viewer sees, by name. */
  projects: readonly ProjectName[];
  jobs: Feed<JobRow>;
  tasks: Feed<TaskRow>;
  runs: Feed<RunRow>;
  agents: Feed<AgentRow>;
  machines: Feed<MachineRow>;
  detail: OpenRun | undefined;
  /** The Board task open on the jobs page, while no run is. */
  openTask: OpenTask | undefined;
}) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const mayWork = useCan("work");
  const { rows: jobRows } = useFeed(jobs, "/api/live/jobs");
  const { rows: taskRows } = useFeed(tasks, "/api/live/tasks");
  const { rows: runRows, status } = useFeed(runs, "/api/live/runs");
  const { rows: agentRows } = useFeed(agents, "/api/live/agents");
  const { rows: machineRows } = useFeed(machines, "/api/live/machines");
  const machineById = useMemo(() => new Map(machineRows.map((m) => [m.id, m])), [machineRows]);

  const agentsBySession = useMemo(
    () => groupBy(agentRows, (a) => a.session_id),
    [agentRows],
  );
  const harnesses = useMemo(() => reportedHarnesses(machineRows, 0) ?? [], [machineRows]);
  const enabledHarnesses = useMemo(() => harnesses.filter((h) => h.enabled), [harnesses]);
  // Archived jobs leave the board, the list, the inbox and their counts.
  const { shown: liveJobs, archived: archivedJobs } = useMemo(() => splitArchived(jobRows), [jobRows]);
  const { live: liveCards, archived: archivedCards } = useMemo(() => panelCards(jobRows, runRows, harnesses), [jobRows, runRows, harnesses]);
  const showArchive = view === "jobs" && archived;
  const cards = showArchive ? archivedCards : liveCards;
  const unstaged = useMemo(() => {
    const claimed = new Set(jobRows.map((j) => j.key));
    return runRows.filter((r) => r.stage === null && !(r.job_key && claimed.has(r.job_key)));
  }, [jobRows, runRows]);
  const sandboxNote = useMemo(() => {
    const states = jobRows.map(sandboxState);
    const running = states.filter((s) => s === "running").length;
    const hibernated = states.filter((s) => s === "hibernated").length;
    if (running + hibernated === 0) return null;
    return `${running} in sandboxes${hibernated > 0 ? `, ${hibernated} hibernated` : ""}`;
  }, [jobRows]);
  const startOfToday = useAfterHydration(() => new Date().setHours(0, 0, 0, 0), 0);
  // Opened without asking the server, so what it last opened is still in the props and must not show.
  const creating = view === "jobs" && !showArchive && mayWork && searchParams.get("new") === "1";
  const detail = creating ? undefined : loadedRun;
  const task = creating ? undefined : loadedTask;
  /** What is open on the right, as the board and the list know it. */
  const opened = creating ? "new" : (detail?.sessionId ?? task?.key);
  const selectedRun = detail && runRows.find((r) => r.session_id === detail.sessionId);
  const selectedJob = selectedRun?.job_key
    ? jobRows.find((j) => j.key === selectedRun.job_key)
    : undefined;

  const waiting = useMemo(() => (view === "inbox" ? inboxItems(liveJobs) : []), [view, liveJobs]);
  const fullView = useFullView();
  const paneFull = fullView.full && (selectedRun ?? task) !== undefined;
  // Here rather than in the pane, so Esc leaves full view while what it shows is still loading too.
  useEscapeToSidePanel({ ...fullView, full: paneFull });
  const [jobView, switchJobView] = useJobView(currentJobView);
  const boardChoices = useBoardChoices(opened);
  const [search, setSearch] = useState("");
  const me = useMe();
  const admin = useCan("admin");
  const [picksWhose, pickWhose] = useWhose(mine, view === "inbox" ? INBOX_MINE_COOKIE : MINE_COOKIE);
  // A viewer has no tasks of their own, so there is nothing to pick.
  const whose = mayWork ? picksWhose : "all";

  // The filter applies to the loaded feeds; the rail's inbox count stays global.
  const tasksWaiting = useMemo(() => {
    if (view !== "jobs" || showArchive) return [];
    const working = new Set(jobRows.filter((j) => j.stage !== "failed").map((j) => j.key));
    return unclaimedTasks(taskRows, working).map((task) => ({ task, repo: taskRepo(task, registry) }));
  }, [view, showArchive, taskRows, jobRows, registry]);
  const options = useMemo(() => {
    const counted = view === "inbox" ? waiting.map((i) => i.job) : showArchive ? archivedJobs : liveJobs;
    return repoOptions(registry, [...counted, ...tasksWaiting.flatMap(({ task, repo }) => (repo ? [{ repo, project: task.project }] : []))]);
  }, [registry, view, waiting, showArchive, archivedJobs, liveJobs, tasksWaiting]);
  const repoLabels = useRepoLabels(options);
  const taskLabels = useMemo(
    () => new Map(tasksWaiting.flatMap(({ task, repo }) => { const label = repo && repoLabels?.get(repo); return label ? [[task.id, label] as const] : []; })),
    [tasksWaiting, repoLabels],
  );
  const [repoChoice, pickRepo] = useRepoFilter(currentRepo);
  const repo = offeredFilter(repoChoice, options, projects);
  // What the search and the repo leave, then of those the viewer's own.
  const found = useMemo(
    () => ({
      cards: cards.filter((c) => inFilter(repo, c) && matches(search, { title: c.title, key: c.jobKey, pr: c.prNumber })),
      tasks: tasksWaiting.filter(({ task, repo: of }) => inFilter(repo, { repo: of, project: task.project }) && matches(search, task)).map(({ task }) => task),
      inbox: waiting.filter(({ job }) => inFilter(repo, job) && matches(search, { title: job.title, key: job.key, pr: prNumberOf(job.pr_url) })),
    }),
    [cards, tasksWaiting, waiting, repo, search],
  );
  const own = useMemo(
    () => ({
      cards: found.cards.filter((c) => isMine(me, c)),
      tasks: found.tasks.filter((t) => isMine(me, { person: t.assignee, createdBy: t.created_by })),
      inbox: found.inbox.filter(({ job }) => isMine(me, { person: job.person, createdBy: job.created_by })),
    }),
    [found, me],
  );
  const { cards: shownCards, tasks: shownTasks, inbox: shownInbox } = whose === "mine" ? own : found;
  const countOf = (of: typeof found) => (view === "inbox" ? of.inbox.length : of.cards.length + of.tasks.length);
  const nothingMatches = shownCards.length + shownTasks.length === 0 && cards.length + tasksWaiting.length > 0;
  const showAll = () => {
    setSearch("");
    pickWhose("all");
    if (repo) pickRepo(null);
  };
  const newJob = useNewJob(creating, taskRows, (key, job) => {
    // Nothing the page is narrowed to may hide the job just added.
    if (!matches(search, { title: job.title, key })) setSearch("");
    if (job.assignee && job.assignee !== me) pickWhose("all");
    const to = registry.find((r) => (job.repo ? r.repo === job.repo : r.is_default));
    if (!inFilter(repo, { repo: to?.repo, project: to?.project_id ?? null })) rememberRepoFilter(null);
    router.push(taskHref(jobView, key, { added: true }), { scroll: false });
  });
  const paneOpen = creating || (selectedRun ?? task) !== undefined;
  // Below lg the open pane takes the whole width, so the list unmounts like in full view and its row keys stop.
  const wide = useWide();
  const paneCovers = paneFull || (paneOpen && !wide);
  const back = closeHref(view, jobView, showArchive);
  // The run working on the open task, which takes its place on the right.
  const taskRun = task && liveCards.find((c) => c.jobKey === task.key && c.stage !== "failed" && c.stage !== "merged")?.latest;
  const taskRunHref = taskRun ? `${jobsHref(jobView, taskRun.session_id)}${paneFull ? "&full=1" : ""}` : null;
  const repoSelect = options.length > 0 && <RepoSelect options={options} projects={projects} value={repo} onChange={pickRepo} />;

  const meta = viewMeta(view);
  const active = runRows.filter((r) => r.status === "active").length;
  const content = (() => {
    switch (view) {
      case "inbox":
        return <Inbox items={waiting} shown={shownInbox} cards={cards} fullView={fullView} wide={wide} onShowAll={showAll} />;
      case "jobs":
        return nothingMatches ? (
          <NoMatch onReset={showAll}>No job matches.</NoMatch>
        ) : showArchive ? (
          <JobList key="archive" cards={shownCards} agentsBySession={agentsBySession} selected={opened} machines={machineById} repoLabels={repoLabels} archived />
        ) : jobView === "board" ? (
          <Board cards={shownCards} tasks={shownTasks} taskLabels={taskLabels} agentsBySession={agentsBySession} selected={opened} machines={machineById} repoLabels={repoLabels} {...boardChoices} />
        ) : (
          <JobList key="list" cards={shownCards} tasks={shownTasks} taskLabels={taskLabels} agentsBySession={agentsBySession} selected={opened} machines={machineById} repoLabels={repoLabels} />
        );
      case "activity":
        return <OtherActivity runs={unstaged} agentsBySession={agentsBySession} selected={detail?.sessionId} />;
      default: {
        const never: never = view;
        throw new Error(`unknown view ${String(never)}`);
      }
    }
  })();

  return (
    <>
      <PanelHeader
        title={showArchive ? "Archived jobs" : meta.title}
        jobView={view === "jobs" && !showArchive ? { current: jobView, onChange: switchJobView } : undefined}
        actions={
          meta.job ? (
            <>
              {(showArchive || archivedCards.length > 0) && (
                <Button render={<Link href={jobsHref(jobView, undefined, !showArchive)} scroll={false} />} variant="ghost" size="sm" className="text-muted-foreground">
                  {!showArchive && <ArchiveIcon data-icon="inline-start" />}
                  {showArchive ? (
                    "Back to jobs"
                  ) : (
                    <>
                      <span className="max-sm:sr-only">Archived</span> {archivedCards.length}
                    </>
                  )}
                </Button>
              )}
              {mayWork && !showArchive && (
                <NewJobLink view={jobView}>
                  <PlusIcon data-icon="inline-start" />
                  <span className="max-sm:sr-only">New job</span>
                </NewJobLink>
              )}
            </>
          ) : undefined
        }
      />
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        {view === "activity" ? (
          <StatsStrip runs={runRows} agentsBySession={agentsBySession} startOfToday={startOfToday} />
        ) : (
          // An open inbox item takes the whole page below lg, the bar's place too.
          <div className={cn("contents", view === "inbox" && searchParams.has("job") && "max-lg:hidden")}>
            <ListBar
              search={search}
              onSearch={setSearch}
              label={view === "inbox" ? "Search the inbox" : "Search jobs"}
              placeholder="Search title, key or pull request"
              filters={
                mayWork
                  ? [
                      { key: "all", label: admin ? "Everyone" : "All", count: countOf(found) },
                      { key: "mine", label: "Mine", count: countOf(own) },
                    ]
                  : []
              }
              shown={whose}
              onShown={pickWhose}
            >
              {repoSelect}
            </ListBar>
          </div>
        )}
        <div className={cn("grid min-h-0 flex-1 grid-cols-1", paneOpen && !paneFull && "lg:grid-cols-[minmax(0,1fr)_min(600px,46%)]")}>
          {/* Below lg the open pane takes the whole width; closing it brings the page back. The class covers the first paint. */}
          {!paneCovers && <div className={cn("contents", paneOpen && "max-lg:hidden")}>{content}</div>}
          {creating && <NewJobPane job={newJob} choices={{ harnesses: enabledHarnesses, repos: registry, machines: machineRows, people }} closeHref={back} />}
          {task && (
            <Suspense key={task.id} fallback={<DetailSkeleton label="Loading task" controls={<PaneControls closeLabel="Close task" closeHref={back} fullView={fullView} />} />}>
              <TaskPane
                id={task.id}
                data={task.data}
                runHref={taskRunHref}
                added={searchParams.get("added") === "1"}
                jobView={jobView}
                fullView={fullView}
                controls={<PaneControls closeLabel="Close task" closeHref={back} fullView={fullView} />}
                jobRows={jobRows}
                machineRows={machineRows}
                harnesses={enabledHarnesses}
                registry={registry}
                people={people}
              />
            </Suspense>
          )}
          {selectedRun && detail && (
            // Keyed by run, so opening another card shows the skeleton instead of holding the last run.
            <Suspense
              key={detail.sessionId}
              fallback={<DetailSkeleton label="Loading run" controls={<PaneControls closeLabel="Close run" closeHref={back} fullView={fullView} />} />}
            >
              <LoadedRunDetail
                data={detail.data}
                run={selectedRun}
                closeHref={back}
                fullView={fullView}
                job={selectedJob}
                machine={selectedJob?.machine_id ? machineById.get(selectedJob.machine_id) : undefined}
                harnesses={harnesses}
                jobSpend={
                  selectedJob
                    ? {
                        usd: spendOf(
                          runRows.filter((r) => r.branch === attemptBranch(selectedJob.key, selectedJob.attempt)),
                          agentsBySession,
                        ),
                        attempt: selectedJob.attempt,
                      }
                    : undefined
                }
              />
            </Suspense>
          )}
        </div>
      </div>
      <PanelFooter
        status={status}
        note={[view === "activity" && `${active} active`, sandboxNote].filter(Boolean).join(" · ")}
        summary={
          showArchive ? (
            plural(shownCards.length, "archived job", "archived jobs")
          ) : view === "jobs" ? (
            <JobsSummary cards={shownCards} tasks={shownTasks} agentsBySession={agentsBySession} startOfToday={startOfToday} />
          ) : (
            footerSummary(view, { sessions: unstaged.length, inbox: shownInbox.length })
          )
        }
        keys={
          paneFull || (fullView.full && shownInbox.length > 0)
            ? FULL_VIEW_KEYS
            : view === "jobs" && jobView === "board" && !showArchive
              ? BOARD_KEYS
              : view === "jobs"
                ? LIST_KEYS
                : view === "inbox"
                  ? INBOX_KEYS
                  : undefined
        }
      />
    </>
  );
}
