import { randomUUID } from "node:crypto";
import { and, desc, eq, like, lt, notInArray, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { z } from "zod";
import type * as schema from "../db/schema";
import { jobs, repoSettings, taskComments, tasks, type TaskRow } from "../db/schema";
import { panelUrl } from "./panel-url";
import { jobId } from "./sources/shapes";
import { kindFromLabels } from "./task-kinds";
import { FACTORY_AUTHOR, GITHUB_FILER, taskPath, type IssueText } from "./tasks";
import { NO_OVERRIDES } from "./ticket-overrides";

// GitHub issues become Board tasks. An open issue with the factory label, in a registered and
// enabled repo, is written to the backlog; a person then presses Start as for any other task. The
// ingest function does it from the App's `issues` deliveries, and the runner now and then reads the
// labelled issues for the ones it missed.
//
// The task keeps the title and body as they were when it was imported. A later edit of the issue is
// never copied by itself: its author may not be someone who may give the factory work, and could
// otherwise change what was reviewed. It is noted beside the task, which shows it, and a person accepts
// it there (lib/task-actions.ts). Taking the label off and adding it again copies the text anew.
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
 * reopened or labelled it, which also starts a new round after a done one. `at` is when GitHub had
 * this text. `edit`: the issue's text changed, from `before`.
 */
export type IssueChange =
  | { kind: "import"; issue: LabeledIssue; relabeled: boolean; again?: boolean; at?: string }
  | { kind: "edit"; issue: LabeledIssue; before: Pick<LabeledIssue, "title" | "body">; at?: string }
  | { kind: "withdraw"; url: string };

/** What an edit replaced, for each field it changed. Loose, since other actions carry `changes` of their own. */
const changedSchema = z.object({ from: z.string().nullish() }).nullish();

const deliverySchema = z.object({
  action: z.string(),
  label: z.object({ name: z.string() }).optional(),
  changes: z.object({ title: changedSchema, body: changedSchema }).nullish(),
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
  const { action, label, changes, issue, repository } = parsed.data;
  switch (action) {
    case "labeled":
      if (!isFactoryLabel(label)) return null;
      break;
    case "opened":
    case "reopened":
    case "edited":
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
  const seen = { repo: repository.full_name, url: issue.html_url, title: issue.title, body: issue.body ?? "", author: issue.user?.login ?? "ghost", labels: issue.labels.map((l) => l.name) };
  const at = issue.updated_at;
  if (action === "edited") {
    // A body that changed with nothing to say it changed from was empty.
    const before = { title: changes?.title?.from ?? seen.title, body: changes?.body ? (changes.body.from ?? "") : seen.body };
    return { kind: "edit", issue: seen, before, at };
  }
  // An issue is opened once, so an `opened` that arrives after its task was done is only late.
  return { kind: "import", issue: seen, relabeled: true, again: action !== "opened", at };
}

const cut = (text: string, max: number, note: string) => (text.length <= max ? text : `${text.slice(0, max - note.length)}${note}`);

/** An issue's title and body as a task holds them. */
const textOf = (issue: Pick<LabeledIssue, "title" | "body">) => ({ title: cut(issue.title, TITLE_MAX, "..."), description: cut(issue.body, DESCRIPTION_MAX, CUT_NOTE) });

const plain = (text: string) => text.replace(/\r\n/g, "\n").trim();
const sameText = (a: IssueText, b: IssueText) => plain(a.title) === plain(b.title) && plain(a.description) === plain(b.description);

const stillHolds = (column: typeof tasks.issue_text | typeof tasks.issue_edit, value: IssueText | null) => sql`${column} is not distinct from ${value === null ? null : JSON.stringify(value)}::jsonb`;

/**
 * Notes a text of the issue seen on GitHub beside its open task, for a person to accept; the task's own
 * text stays. `before` is what an edit replaced, for a task from before the issue's text was kept.
 */
async function noteText(db: Db, task: TaskRow, issue: LabeledIssue, at: string | undefined, before?: Pick<LabeledIssue, "title" | "body">): Promise<IssueOutcome> {
  if (task.status === "done" || task.status === "canceled") return null;
  const base = task.issue_text ?? (before && { ...textOf(before), at: null });
  if (!base) return null;
  const seen = { ...textOf(issue), at: at ?? null };
  const pending = task.issue_edit;
  // A delivery from before the text already known. A date that can't be read is never older.
  if (Date.parse(seen.at ?? "") < Date.parse((pending ?? base).at ?? "")) return null;
  const back = sameText(seen, base);
  // Nothing new. A waiting text also keeps its id, which is what Accept names.
  if (back ? !pending && task.issue_text : pending && sameText(seen, pending)) return null;
  const next = back
    ? { issue_text: pending ? { ...base, at: seen.at ?? base.at } : base, issue_edit: null }
    : { issue_text: base, issue_edit: { ...seen, id: randomUUID() } };
  // Only over what was read, so of two writers at once neither undoes the other. `updated_at` stays, since it orders withdrawals and rounds.
  const noted = await db
    .update(tasks)
    .set(next)
    .where(and(eq(tasks.id, task.id), stillHolds(tasks.issue_text, task.issue_text), stillHolds(tasks.issue_edit, pending)))
    .returning({ id: tasks.id });
  return next.issue_edit && noted.length > 0 ? "edited" : null;
}

export type IssueOutcome = "imported" | "restored" | "reopened" | "edited" | "withdrawn" | null;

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
  const { issue, at } = change;
  const [repo] = await db
    .select({ repo: repoSettings.repo })
    .from(repoSettings)
    .where(and(eq(sql`lower(${repoSettings.repo})`, issue.repo.toLowerCase()), eq(repoSettings.enabled, true)));
  if (!repo) return null;
  const roundsOf = () => db.select().from(tasks).where(eq(tasks.issue_url, issue.url)).orderBy(desc(tasks.issue_round));
  if (change.kind === "edit") {
    const [latest] = await roundsOf();
    return latest ? noteText(db, latest, issue, at, change.before) : null;
  }
  const { relabeled, again } = change;
  const kind = kindFromLabels(issue.labels ?? []);
  // A restored task keeps the kind a person chose unless a label names one now.
  const copied = textOf(issue);
  const text = { ...copied, issue_text: { ...copied, at: at ?? null }, issue_edit: null, ...(kind && { kind }) };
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
  const rounds = await roundsOf();
  const [latest] = rounds;
  if (latest && latest.status !== "done" && latest.status !== "canceled") return noteText(db, latest, issue, at);
  if (!relabeled) return null;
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
  if (at && !(Date.parse(at) > latest.updated_at.getTime())) return null;
  const id = randomUUID();
  // Two deliveries at once both pick this round, and one of them files it.
  const next = await db
    .insert(tasks)
    .values({ id, kind: latest.kind, done_when: latest.done_when, agent_team: latest.agent_team, ...filed, issue_round: latest.issue_round + 1 })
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
 * An open task's issue that reads otherwise, with its delivery missed, is noted as of `readAt`.
 */
export async function reconcileIssues(db: Db, repo: string, issues: readonly LabeledIssue[], { complete, readAt }: { complete: boolean; readAt: Date }) {
  let imported = 0;
  for (const issue of issues) if ((await applyIssueChange(db, { kind: "import", issue, relabeled: false, at: readAt.toISOString() })) === "imported") imported++;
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

