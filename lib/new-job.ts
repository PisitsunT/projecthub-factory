import { teamProblems } from "@/lib/agent-team";
import { adminEmails, can, canIn, type SessionUser } from "@/lib/auth/owner";
import { REFUSED } from "@/lib/auth/roles";
import type { Harness } from "@/lib/harness";
import { JOB_IMAGE_TYPES, MAX_JOB_IMAGE_BYTES, newJobSchema, type ImageUploadOutcome, type NewJob, type NewJobOutcome } from "@/lib/new-job-schema";
import type { FileDraft, FiledJob, ImageFile } from "@/lib/sources/types";
import { defaultRepo, repoLabel, REPOSITORY_GROUP, type Registry } from "@/lib/repositories";
import { missingToStart } from "@/lib/task-kinds";
import { HARNESS_GROUP, RUNS_ON_GROUP, RUNS_ON_LABELS } from "@/lib/ticket-overrides";

// A job started from the panel is filed in its source like any other: on the Board, as a task the
// runners claim. Questions, stops and write-back then work as they do for any source's job. A
// harness or execution chosen in the form goes along as the same override label an issue would
// carry, and so does the repo, default or not.

export type NewJobDeps = {
  user: () => Promise<SessionUser | null | undefined>;
  file: (draft: FileDraft, by: string) => Promise<FiledJob>;
  /** What the machines `user` can use report; null when none has reported its harnesses yet. */
  harnesses: (user: Asker) => Promise<Harness[] | null>;
  /** The repositories `user` works in, with their own default one. */
  registry: (user: Asker) => Promise<Registry>;
  /** Who `user` can give a task of `project` to, in lower case; the configured admins alone when left out. */
  people?: (user: Asker, project: string | null) => Promise<string[]>;
};

/** Whoever the form is for: what it offers depends on them. */
export type Asker = SessionUser | null | undefined;

type Refused = { ok: false; message: string };

/** The override labels the form's repository, harness and place stand for, and the project the repository is in. */
export async function jobLabels(
  deps: Pick<NewJobDeps, "harnesses" | "registry">,
  user: Asker,
  { provider, execution, repo }: Pick<NewJob, "provider" | "execution" | "repo">,
): Promise<{ ok: true; labels: NonNullable<FileDraft["labels"]>; project: string | null } | Refused> {
  const labels: NonNullable<FileDraft["labels"]> = [];
  const registry = await deps.registry(user);
  const target = repo ? registry.find((r) => r.repo === repo) : defaultRepo(registry);
  if (repo && !target?.enabled) return { ok: false, message: `${repo} is not an enabled repository.` };
  // Left to the factory's default it could land in a project they aren't in.
  if (!target && !can(user, "admin")) return { ok: false, message: "Pick a repository." };
  if (target && !canIn(user, "work", target.project_id)) return { ok: false, message: REFUSED.work };
  if (target) labels.push({ group: REPOSITORY_GROUP, name: repoLabel(registry, target) });
  if (provider) {
    const harness = (await deps.harnesses(user))?.find((h) => h.id === provider && h.enabled);
    if (!harness) return { ok: false, message: `No machine reports an enabled harness ${provider}.` };
    labels.push({ group: HARNESS_GROUP, name: harness.name });
  }
  if (execution) labels.push({ group: RUNS_ON_GROUP, name: RUNS_ON_LABELS[execution] });
  return { ok: true, labels, project: target?.project_id ?? null };
}

/** Only someone who works in a task's project can have it. */
export async function jobPeople(
  deps: Pick<NewJobDeps, "people">,
  user: Asker,
  { assignee }: Pick<NewJob, "assignee">,
  project: string | null,
): Promise<{ ok: true } | Refused> {
  if (!assignee) return { ok: true };
  const people = deps.people ? await deps.people(user, project) : adminEmails();
  return people.includes(assignee.trim().toLowerCase()) ? { ok: true } : { ok: false, message: `${assignee} can't be assigned tasks here.` };
}

export async function createJob(deps: NewJobDeps, input: unknown): Promise<NewJobOutcome> {
  const user = await deps.user();
  if (!can(user, "work")) return { ok: false, status: 403, message: REFUSED.work };
  const parsed = newJobSchema.safeParse(input);
  if (!parsed.success) return { ok: false, status: 400, message: parsed.error.issues[0]?.message ?? "The job is not valid." };
  const { provider, execution, repo, ...draft } = parsed.data;
  const asked = await jobLabels(deps, user, { provider, execution, repo });
  if (!asked.ok) return { ...asked, status: 400 };
  if (draft.agentTeam) {
    const problems = teamProblems(draft.agentTeam, await deps.harnesses(user));
    if (problems.length > 0) return { ok: false, status: 400, message: problems.join(" ") };
  }
  const people = await jobPeople(deps, user, draft, asked.project);
  if (!people.ok) return { ...people, status: 400 };
  const { labels } = asked;
  // Kept rather than refused, so nothing written in a form that can't show what is missing is lost.
  const missing = draft.backlog ? [] : missingToStart({ ...draft, done_when: draft.doneWhen });
  try {
    const filed = await deps.file({ ...draft, ...(missing.length > 0 && { backlog: true }), ...(labels.length > 0 && { labels }) }, user!.email);
    return { ok: true, identifier: filed.key, url: filed.url, ...(missing.length > 0 && { missing }) };
  } catch (error) {
    return { ok: false, status: 502, message: `Could not file the job: ${error instanceof Error ? error.message : String(error)}` };
  }
}

export type ImageUploadDeps = {
  user: () => Promise<SessionUser | null | undefined>;
  upload: (image: ImageFile) => Promise<string>;
};

/** Stores an image for a job someone is about to file; the form puts the returned markdown in the description. */
export async function uploadJobImage(deps: ImageUploadDeps, file: File | null): Promise<ImageUploadOutcome> {
  if (!can(await deps.user(), "work")) return { ok: false, status: 403, message: REFUSED.work };
  if (!file) return { ok: false, status: 400, message: "No image was sent." };
  if (!(JOB_IMAGE_TYPES as readonly string[]).includes(file.type)) return { ok: false, status: 400, message: `${file.name} is not a PNG, JPEG, WebP or GIF image.` };
  if (file.size > MAX_JOB_IMAGE_BYTES) return { ok: false, status: 413, message: `${file.name} is larger than 4 MB.` };
  try {
    const markdown = await deps.upload({ filename: file.name, contentType: file.type, bytes: new Uint8Array(await file.arrayBuffer()) });
    return { ok: true, markdown };
  } catch (error) {
    return { ok: false, status: 502, message: `Could not upload ${file.name}: ${error instanceof Error ? error.message : String(error)}` };
  }
}
