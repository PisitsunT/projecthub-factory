"use server";

import { db } from "@/db/client";
import { panelUser } from "@/lib/auth/server";
import { setMaxJobs } from "@/lib/machine-jobs";
import { issueKey, revokeKey } from "@/lib/machine-keys";
import { claimMachine as claim, releaseMachine as release, shareMachine as share, shareWithProject as shareInProject } from "@/lib/machine-owner";
import { connectMachine as connect } from "@/lib/machine-requests";
import { askUninstall } from "@/lib/machine-uninstall";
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

/** Lets in the machine that shows this code, for its person or everyone. */
export async function connectMachine(code: string, shared: boolean) {
  return connect(deps, code, shared);
}

export async function issueMachineKey(id: string) {
  return issueKey(deps, id);
}

export async function revokeMachineKey(id: string) {
  return revokeKey(deps, id);
}

/** Has the machine's runner remove its own service and stop. */
export async function uninstallRunner(id: string) {
  return askUninstall(deps, id);
}

/** How many jobs the machine runs at once. */
export async function setMachineJobs(id: string, max: number) {
  return setMaxJobs(deps, id, max);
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
