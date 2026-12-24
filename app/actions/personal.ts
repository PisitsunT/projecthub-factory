"use server";

import { db } from "@/db/client";
import { panelUser } from "@/lib/auth/server";
import { claimMachine as claim, releaseMachine as release, shareMachine as share, shareWithProject as shareInProject } from "@/lib/machine-owner";
import { harnessesFor } from "@/lib/new-job-deps";
import {
  savePersonDefault,
  savePersonRepo,
  savePersonSettings,
  type PersonDefaultInput,
  type PersonRepoInput,
  type PersonSettingsDeps,
  type PersonSettingsInput,
} from "@/lib/person-settings";
import { registryFor } from "@/lib/projects";
import { readRegistry } from "@/lib/repositories";

const deps: PersonSettingsDeps = { db, user: panelUser, registry: async () => registryFor(await panelUser(), await readRegistry(db), "work"), harnesses: harnessesFor };

export async function saveMySettings(input: PersonSettingsInput) {
  return savePersonSettings(deps, input);
}

export async function saveMyRepository(input: PersonRepoInput) {
  return savePersonRepo(deps, input);
}

export async function saveMyDefaultRepository(input: PersonDefaultInput) {
  return savePersonDefault(deps, input);
}

export async function claimMachine(id: string) {
  return claim(deps, id);
}

export async function releaseMachine(id: string) {
  return release(deps, id);
}

export async function shareMachine(id: string, shared: boolean) {
  return share(deps, id, shared);
}

export async function shareWithProject(id: string, project: string | null) {
  return shareInProject(deps, id, project);
}
