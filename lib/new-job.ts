import { isAllowlisted, isOwner, type SessionUser } from "@/lib/auth/owner";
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
  /** What the machines report; null when none has reported its harnesses yet. */
  harnesses: () => Promise<Harness[] | null>;
  registry: () => Promise<Registry>;
};

type Refused = { ok: false; message: string };

/** The override labels the form's repository, harness and place stand for. */
export async function jobLabels(
  deps: Pick<NewJobDeps, "harnesses" | "registry">,
  { provider, execution, repo }: Pick<NewJob, "provider" | "execution" | "repo">,
): Promise<{ ok: true; labels: NonNullable<FileDraft["labels"]> } | Refused> {
  const labels: NonNullable<FileDraft["labels"]> = [];
  const registry = await deps.registry();
  const target = repo ? registry.find((r) => r.repo === repo) : defaultRepo(registry);
  if (repo && !target?.enabled) return { ok: false, message: `${repo} is not an enabled repository.` };
  if (target) labels.push({ group: REPOSITORY_GROUP, name: repoLabel(registry, target) });
  if (provider) {
    const harness = (await deps.harnesses())?.find((h) => h.id === provider && h.enabled);
    if (!harness) return { ok: false, message: `No machine reports an enabled harness ${provider}.` };
    labels.push({ group: HARNESS_GROUP, name: harness.name });
  }
  if (execution) labels.push({ group: RUNS_ON_GROUP, name: RUNS_ON_LABELS[execution] });
  return { ok: true, labels };
}

/** Only an owner can open the panel, so only an owner can be responsible for a task. */
export function jobPeople({ assignee }: Pick<NewJob, "assignee">): { ok: true } | Refused {
  return assignee && !isAllowlisted(assignee) ? { ok: false, message: `${assignee} is not an owner of this factory.` } : { ok: true };
}

export async function createJob(deps: NewJobDeps, input: unknown): Promise<NewJobOutcome> {
  const user = await deps.user();
  if (!isOwner(user)) return { ok: false, status: 403, message: "Only the factory owner can start jobs." };
  const parsed = newJobSchema.safeParse(input);
  if (!parsed.success) return { ok: false, status: 400, message: parsed.error.issues[0]?.message ?? "The job is not valid." };
  const { provider, execution, repo, ...draft } = parsed.data;
  const people = jobPeople(draft);
  if (!people.ok) return { ...people, status: 400 };
  const asked = await jobLabels(deps, { provider, execution, repo });
  if (!asked.ok) return { ...asked, status: 400 };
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

/** Stores an image for a job the owner is about to file; the form puts the returned markdown in the description. */
export async function uploadJobImage(deps: ImageUploadDeps, file: File | null): Promise<ImageUploadOutcome> {
  if (!isOwner(await deps.user())) return { ok: false, status: 403, message: "Only the factory owner can add images." };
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
