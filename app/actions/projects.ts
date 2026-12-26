"use server";

import { db } from "@/db/client";
import { panelUser } from "@/lib/auth/server";
import {
  deleteProject as remove,
  moveRepository as move,
  removeProjectPerson as removePerson,
  saveProject as save,
  saveProjectPerson as savePerson,
  type PersonInput,
  type ProjectDeps,
  type ProjectInput,
  type RepoMove,
} from "@/lib/projects";

const deps: ProjectDeps = { db, user: panelUser };

export async function saveProject(input: ProjectInput) {
  return save(deps, input);
}

export async function moveRepository(input: RepoMove) {
  return move(deps, input);
}

export async function deleteProject(id: string) {
  return remove(deps, id);
}

export async function saveProjectPerson(input: PersonInput) {
  return savePerson(deps, input);
}

export async function removeProjectPerson(input: { project: string; email: string }) {
  return removePerson(deps, input);
}
