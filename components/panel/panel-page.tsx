import { cookies } from "next/headers";
import { Suspense } from "react";
import { JOB_VIEW_COOKIE, MINE_COOKIE, parseJobView, parseMine } from "@/components/panel/job-view";
import { LivePanel, type DetailProps, type PanelView } from "@/components/panel/live-panel";
import { PanelPageSkeleton } from "@/components/panel/skeletons";
import type { TaskFeeds } from "@/components/panel/task-detail";
import { db } from "@/db/client";
import {
  agentsOverviewQuery,
  jobAuditQuery,
  jobEvidenceQuery,
  jobsQuery,
  jobStagesQuery,
  load,
  machinesQuery,
  parseJobKey,
  runJob,
  runsQuery,
  sessionAgentsQuery,
  sessionEventsQuery,
  sessionStagesQuery,
  taskCommentsQuery,
  taskIdForKey,
  taskQuery,
  tasksQuery,
} from "@/lib/live-queries";
import { assertMachineScope, assertScope, assertUser } from "@/lib/auth/server";
import { peopleFor } from "@/lib/members";
import { panelRepos } from "@/lib/new-job-deps";
import { projectNames } from "@/lib/projects";
import { REPO_FILTER_COOKIE, repoFilter } from "@/lib/repo-filter";
import { parseSessionId, runFeedPath } from "@/lib/run-links";

async function loadDetail(sessionId: string, { jobKey, jobId }: NonNullable<Awaited<ReturnType<typeof runJob>>>): Promise<DetailProps> {
  const [agents, events, stages, audit, evidence] = await Promise.all([
    load(sessionAgentsQuery(sessionId)),
    load(sessionEventsQuery(sessionId)),
    load(jobKey ? jobStagesQuery(jobKey) : sessionStagesQuery(sessionId)),
    jobId ? load(jobAuditQuery(jobId)) : undefined,
    jobId && jobKey ? load(jobEvidenceQuery(jobKey)) : undefined,
  ]);
  const stagesPath = jobKey
    ? `/api/live/jobs/${encodeURIComponent(jobKey)}/stages`
    : runFeedPath("stages", sessionId);
  const auditFeed = audit && jobKey ? { feed: audit, path: `/api/live/jobs/${encodeURIComponent(jobKey)}/audit` } : undefined;
  const evidenceFeed = evidence && jobKey ? { feed: evidence, path: `/api/live/jobs/${encodeURIComponent(jobKey)}/evidence` } : undefined;
  return { sessionId, agents, events, stages, stagesPath, audit: auditFeed, evidence: evidenceFeed };
}

async function loadTask(id: string): Promise<TaskFeeds> {
  const [task, comments] = await Promise.all([load(taskQuery(id)), load(taskCommentsQuery(id))]);
  return { task, comments };
}

async function Panel({ view, searchParams }: { view: PanelView; searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { run, job, task, view: rawView, repo, archived } = await searchParams;
  const sessionId = parseSessionId(typeof run === "string" ? run : undefined);
  const user = await assertUser();
  const scope = await assertScope();
  // A link to a run they don't see opens the page without it.
  const seen = sessionId ? await runJob(sessionId) : null;
  // Not awaited: the page streams while the run's own feeds load, and the side panel waits for them on its own.
  const detail = sessionId && seen ? { sessionId, data: loadDetail(sessionId, seen) } : undefined;
  const taskId = view === "jobs" && !detail && typeof task === "string" ? await taskIdForKey(task) : undefined;
  const openTask = taskId && typeof task === "string" ? { id: taskId, key: task, data: loadTask(taskId) } : undefined;
  const [jobs, tasks, runs, agents, machines, jar, registry, people, projects] = await Promise.all([
    load(jobsQuery(scope)),
    load(tasksQuery(scope)),
    load(runsQuery(scope)),
    load(agentsOverviewQuery(scope)),
    load(machinesQuery(await assertMachineScope())),
    cookies(),
    panelRepos(user),
    peopleFor(db, user),
    projectNames(db, user),
  ]);
  const jobView = parseJobView(rawView) ?? parseJobView(jar.get(JOB_VIEW_COOKIE)?.value) ?? "board";
  return (
    <LivePanel
      view={view}
      jobView={jobView}
      mine={parseMine(jar.get(MINE_COOKIE)?.value)}
      repo={repoFilter(repo, jar.get(REPO_FILTER_COOKIE)?.value)}
      archived={view === "jobs" && archived === "1"}
      registry={registry}
      people={people}
      projects={projects}
      jobs={jobs}
      tasks={tasks}
      runs={runs}
      agents={agents}
      machines={machines}
      detail={detail}
      openTask={openTask}
      inboxKey={typeof job === "string" ? parseJobKey(job) : undefined}
    />
  );
}

/** The inbox, the jobs page (board or list) and the other-activity page share their data, their live feeds and run detail. */
export function PanelPage({ view, searchParams }: { view: PanelView; searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  return (
    <Suspense fallback={<PanelPageSkeleton view={view} />}>
      <Panel view={view} searchParams={searchParams} />
    </Suspense>
  );
}
