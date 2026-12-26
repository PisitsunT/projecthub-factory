import type { RepoSettingsRow, TaskRow } from "../db/schema";
import { labelMatches } from "./repo-name";

// A task is work written on the Board (lib/sources/board.ts). It is only the request: once a runner
// claims it, a jobs row holds the run. Pure, so the panel, the actions and the source share the rules.
//
//   backlog      written down; no runner touches it
//   ready        someone asked for an attempt; only New job, Start and Retry put a task here
//   in_progress  a runner announced the claim
//   in_review    its pull request is open
//   done         the pull request merged, or someone marked it done
//   failed       the attempt failed; Retry makes it ready again
//   canceled     taken off the Board, or its run was stopped

export const TASK_STATUSES = ["backlog", "ready", "in_progress", "in_review", "done", "failed", "canceled"] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

export const TASK_LABELS: Record<TaskStatus, string> = {
  backlog: "Backlog",
  ready: "Waiting for a runner",
  in_progress: "In progress",
  in_review: "In review",
  done: "Done",
  failed: "Failed",
  canceled: "Canceled",
};

/** What a repository's task keys may start with: PF in PF-12. */
export const TASK_PREFIX = /^[A-Z][A-Z0-9]{0,9}$/;
/** Never a repository's: TASK names the tasks from before keys went by repository and those filed with none, GH and FAC are other sources'. */
export const RESERVED_PREFIXES: readonly string[] = ["TASK", "GH", "FAC"];

export const taskPath = (key: string) => `/tasks/${key}`;

/** A GitHub issue's title and body as a task holds them; `at` is when GitHub had this text, where known. */
export type IssueText = { title: string; description: string; at: string | null };
/** Text waiting to be accepted. Its `id` names the version a person saw, so a later one is not accepted unread. */
export type IssueEdit = IssueText & { id: string };

/** A GitHub issue's URL as GitHub itself writes it, `owner/name#12`; undefined for any other URL. */
export function issueRef(url: string) {
  const [, repo, number] = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/(\d+)$/.exec(url) ?? [];
  return repo && number ? { repo, number: Number(number), text: `${repo}#${number}` } : undefined;
}

/** Who filed a task that came from a GitHub issue: its author's login, which is nobody's email. */
export const GITHUB_FILER = "github:";

/** Who signs what the factory itself writes on a task. */
export const FACTORY_AUTHOR = "projecthub-factory";

/** Whether a task is `person`'s own: they filed it, or it came from a GitHub issue, which is everyone's. */
export const ownsTask = (person: string, createdBy: string | null) => createdBy !== null && (createdBy === person || createdBy.startsWith(GITHUB_FILER));

/** The task's text as the agent gets it: with when it is done, and for one from a GitHub issue how its pull request closes that issue. */
export function taskBrief(task: Pick<TaskRow, "description" | "issue_url" | "done_when">) {
  const issue = task.issue_url && issueRef(task.issue_url);
  const doneWhen = task.done_when?.trim();
  if (!issue && !doneWhen) return task.description;
  return [task.description.trim(), doneWhen && `## Done when\n\n${doneWhen}`, issue && `This task came from the GitHub issue ${task.issue_url}. Put \`Fixes ${issue.text}\` on a line of its own in the pull request body.`].filter(Boolean).join("\n\n");
}

/** No runner has started an attempt that is still going, so the task may still be changed. */
export const EDITABLE: readonly TaskStatus[] = ["backlog", "ready", "failed", "canceled"];

/** Still open with no run going, so someone who did the work themselves may mark it done. */
export const FINISHABLE: readonly TaskStatus[] = ["backlog", "ready", "failed"];

const IMAGE_PATH = "/api/tasks/images/";
export const taskImagePath = (id: string) => `${IMAGE_PATH}${id}`;
/** An image stored with a task, as its markdown embeds it: the alt text, the path and the image's id. */
export const taskImages = () => /!\[([^\]]*)\]\((\/api\/tasks\/images\/([0-9a-f-]{36}))\)/g;

const STORED_LINK = `${IMAGE_PATH}[0-9a-f-]{36}`;
/** Where GitHub keeps an issue's images: its attachments, now and in older forms, and files of a repo. Its camo host is left out, since that only relays other sites. */
const issueImageLink = [
  "https://github\\.com/user-attachments/assets/[\\w-]+",
  "https://github\\.com/[\\w.-]+/[\\w.-]+/(?:assets|blob|raw)/[^\\s\"'<>()]+",
  "https://(?:raw|user-images|private-user-images)\\.githubusercontent\\.com/[^\\s\"'<>()]+",
].join("|");
/** The images in the text of a task from a GitHub issue, stored with the task or kept by GitHub, as markdown or as the `<img>` tag GitHub writes for a pasted one: what comes before the link, then the link. */
export const issueImages = () => new RegExp(`(!\\[[^\\]]*\\]\\(|<img\\b[^>]*?\\ssrc=["'])(${STORED_LINK}|${issueImageLink})(?:["'][^>]*>|(?:\\s+["'][^)\\n]*)?\\))`, "gi");

/** The Board's first column: tasks waiting to start. `working` holds the keys of the jobs that haven't failed; those show as their job's card. */
export const unclaimedTasks = <T extends Pick<TaskRow, "key" | "status">>(tasks: readonly T[], working: ReadonlySet<string>) =>
  tasks.filter((t) => (t.status === "backlog" || t.status === "ready") && !working.has(t.key));

export type RepoRef = Pick<RepoSettingsRow, "repo" | "display_name" | "enabled" | "is_default">;

/** The registered repo a task asks for, else the default one, as the claim routes it (routeRepo in ./repositories). */
export function taskRepo(task: Pick<TaskRow, "overrides">, registry: readonly RepoRef[]) {
  const asked = task.overrides.repository;
  const matches = asked.length === 1 ? labelMatches(registry, asked[0]!) : [];
  if (matches.length === 1 && matches[0]!.enabled) return matches[0]!.repo;
  return registry.find((r) => r.is_default)?.repo;
}
