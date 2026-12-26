"use server";

import { db } from "@/db/client";
import { newJobDeps } from "@/lib/new-job-deps";
import type { TaskEdit } from "@/lib/new-job-schema";
import { acceptIssueEdit as accept, backlogTask as backlog, cancelTask as cancel, editTask as edit, finishTask as finish, startTask as start, type TaskDeps } from "@/lib/task-actions";

const deps: TaskDeps = { db, user: newJobDeps.user, newJob: newJobDeps };

export async function startTask(id: string, machine?: string | null) {
  return start(deps, id, machine);
}

export async function backlogTask(id: string) {
  return backlog(deps, id);
}

export async function finishTask(id: string) {
  return finish(deps, id);
}

export async function cancelTask(id: string) {
  return cancel(deps, id);
}

export async function editTask(id: string, input: TaskEdit) {
  return edit(deps, id, input);
}

export async function acceptIssueEdit(id: string, edit: string) {
  return accept(deps, id, edit);
}
