import { randomUUID } from "node:crypto";
import { and, desc, eq, like, lt, notInArray, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { z } from "zod";
import type * as schema from "../db/schema";
import { jobs, repoSettings, taskComments, tasks } from "../db/schema";
import { panelUrl } from "./panel-url";
import { jobId } from "./sources/shapes";
import { kindFromLabels } from "./task-kinds";
import { FACTORY_AUTHOR, GITHUB_FILER, taskPath } from "./tasks";
import { NO_OVERRIDES } from "./ticket-overrides";

// GitHub issues become Board tasks. An open issue with the factory label, in a registered and
// enabled repo, is written to the backlog; a person then presses Start as for any other task. The
// ingest function does it from the App's `issues` deliveries, and the runner now and then reads the
// labelled issues for the ones it missed.
//
// The task keeps the title and body as they were when it was imported. Later edits of the issue are
// not copied: its author may not be someone who may give the factory work, and could otherwise
// change what was reviewed. Taking the label off and adding it again copies them anew.
//
// A done task stays as it was, with its comments, job and pull request. Reopening or labelling its
// issue again files a new backlog task, the issue's next round.

export const ISSUE_LABEL = "factory";

// What the task form accepts (lib/new-job-schema.ts), so an imported task can still be edited.
const TITLE_MAX = 200;
const DESCRIPTION_MAX = 10_000;
const CUT_NOTE = "\n\n(Cut here. The rest is in the GitHub issue.)";

type Db = Pick<NodePgDatabase<typeof schema>, "select" | "insert" | "update">;

export type LabeledIssue = { repo: string; url: string; title: string; body: string; author: string; labels?: string[] };
/**
 * `relabeled`: a person just asked for it, which also brings back a canceled task. `again`: they
 * reopened or labelled it, which also starts a new round after a done one; `at` is when GitHub says
 * the issue last changed.
 */
export type IssueChange = { kind: "import"; issue: LabeledIssue; relabeled: boolean; again?: { at?: string } } | { kind: "withdraw"; url: string };

const deliverySchema = z.object({
  action: z.string(),
  label: z.object({ name: z.string() }).optional(),
  issue: z.object({
    html_url: z.string(),
    title: z.string(),
    body: z.string().nullable().optional(),
    state: z.string(),
    updated_at: z.string().optional(),
    user: z.object({ login: z.string() }).nullable().optional(),
    labels: z.array(z.object({ name: z.string() })).default([]),
  }),
  repository: z.object({ full_name: z.string() }),
});

const isFactoryLabel = (label: { name: string } | undefined) => label?.name.toLowerCase() === ISSUE_LABEL;

/** What an `issues` delivery means for the backlog; null when nothing. */
export function issueChange(event: string, body: unknown): IssueChange | null {
  if (event !== "issues") return null;
  const parsed = deliverySchema.safeParse(body);
  if (!parsed.success) return null;
  const { action, label, issue, repository } = parsed.data;
  switch (action) {
    case "labeled":
      if (!isFactoryLabel(label)) return null;
      break;
    case "opened":
    case "reopened":
      if (!issue.labels.some(isFactoryLabel)) return null;
      break;
    case "unlabeled":
      return isFactoryLabel(label) ? { kind: "withdraw", url: issue.html_url } : null;
    case "closed":
    case "deleted":
    case "transferred":
      return { kind: "withdraw", url: issue.html_url };
    default:
      return null;
  }
  if (issue.state !== "open") return null;
  return {
    kind: "import",
    issue: { repo: repository.full_name, url: issue.html_url, title: issue.title, body: issue.body ?? "", author: issue.user?.login ?? "ghost", labels: issue.labels.map((l) => l.name) },
    relabeled: true,
    // An issue is opened once, so an `opened` that arrives after its task was done is only late.
    ...(action !== "opened" && { again: { at: issue.updated_at } }),
  };
}

const cut = (text: string, max: number, note: string) => (text.length <= max ? text : `${text.slice(0, max - note.length)}${note}`);

export type IssueOutcome = "imported" | "restored" | "reopened" | "withdrawn" | null;

/** Applies a change once: an issue has one task per round, and only a backlog task is withdrawn. */
export async function applyIssueChange(db: Db, change: IssueChange): Promise<IssueOutcome> {
  if (change.kind === "withdraw") {
    const gone = await db
      .update(tasks)
      .set({ status: "canceled", updated_at: sql`now()` })
      .where(and(eq(tasks.issue_url, change.url), eq(tasks.status, "backlog")))
      .returning({ id: tasks.id });
    return gone.length > 0 ? "withdrawn" : null;
  }
  const { issue, relabeled, again } = change;
  const [repo] = await db
    .select({ repo: repoSettings.repo })
    .from(repoSettings)
    .where(and(eq(sql`lower(${repoSettings.repo})`, issue.repo.toLowerCase()), eq(repoSettings.enabled, true)));
  if (!repo) return null;
  const kind = kindFromLabels(issue.labels ?? []);
  // A restored task keeps the kind a person chose unless a label names one now.
  const text = { title: cut(issue.title, TITLE_MAX, "..."), description: cut(issue.body, DESCRIPTION_MAX, CUT_NOTE), ...(kind && { kind }) };
  const filed = {
    ...text,
    status: "backlog" as const,
    // The full name, since a display name can change before the task is started.
    overrides: { ...NO_OVERRIDES, repository: [repo.repo] },
    issue_url: issue.url,
    created_by: `${GITHUB_FILER}${issue.author}`,
  };
  const added = await db
    .insert(tasks)
    // A UUID like the form's own ids, which Edit checks.
    .values({ id: randomUUID(), ...filed })
    .onConflictDoNothing()
    .returning({ id: tasks.id });
  if (added.length > 0) return "imported";
  if (!relabeled) return null;
  const rounds = await db.select().from(tasks).where(eq(tasks.issue_url, issue.url)).orderBy(desc(tasks.issue_round));
  const [latest] = rounds;
  if (latest?.status === "canceled") {
    const restored = await db
      .update(tasks)
      .set({ ...text, status: "backlog", updated_at: sql`now()` })
      .where(and(eq(tasks.id, latest.id), eq(tasks.status, "canceled")))
      .returning({ id: tasks.id });
    return restored.length > 0 ? "restored" : null;
  }
  // An earlier round that someone moved back to the backlog is still open work.
  if (!again || latest?.status !== "done" || rounds.some((t) => t.status !== "done" && t.status !== "canceled")) return null;
  // A delivery from before the task was done, redelivered by hand. A date that can't be read counts as one.
  if (again.at && !(Date.parse(again.at) > latest.updated_at.getTime())) return null;
  const id = randomUUID();
  // Two deliveries at once both pick this round, and one of them files it.
  const next = await db
    .insert(tasks)
    .values({ id, kind: latest.kind, done_when: latest.done_when, ...filed, issue_round: latest.issue_round + 1 })
    .onConflictDoNothing()
    .returning({ id: tasks.id });
  if (next.length === 0) return null;
  const [job] = await db.select({ pr: jobs.pr_url }).from(jobs).where(eq(jobs.id, jobId("board", latest.id)));
  const earlier = `Filed again from the GitHub issue. The earlier round is ${latest.key}: ${panelUrl()}${taskPath(latest.key)}`;
  await db.insert(taskComments).values({ id: `${id}:reopened`, task_id: id, author: FACTORY_AUTHOR, body: [earlier, job?.pr && `Its pull request: ${job.pr}`].filter(Boolean).join("\n\n") });
  return "reopened";
}

/**
 * Brings the backlog in line with every labelled open issue of a repo, read at `readAt`. A canceled
 * task stays canceled, since a person may have canceled it, and one that changed after the read is left alone.
 */
export async function reconcileIssues(db: Db, repo: string, issues: readonly LabeledIssue[], { complete, readAt }: { complete: boolean; readAt: Date }) {
  let imported = 0;
  for (const issue of issues) if ((await applyIssueChange(db, { kind: "import", issue, relabeled: false })) === "imported") imported++;
  if (!complete) return { imported, withdrawn: 0 };
  // Escaped, since a repo name may hold `_`, which LIKE takes as any character.
  const prefix = `https://github.com/${repo.toLowerCase()}/issues/`.replace(/[\\%_]/g, "\\$&");
  const urls = issues.map((i) => i.url);
  const stale = await db
    .update(tasks)
    .set({ status: "canceled", updated_at: sql`now()` })
    .where(
      and(
        eq(tasks.status, "backlog"),
        like(sql`lower(${tasks.issue_url})`, `${prefix}%`),
        lt(tasks.updated_at, readAt),
        urls.length > 0 ? notInArray(tasks.issue_url, urls) : undefined,
      ),
    )
    .returning({ id: tasks.id });
  return { imported, withdrawn: stale.length };
}

