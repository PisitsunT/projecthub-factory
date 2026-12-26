"use server";

import { db } from "@/db/client";
import { machines } from "@/db/schema";
import { panelUser } from "@/lib/auth/server";
import type { RepoName } from "@/lib/github/app";
import { branchExists, installationRepos } from "@/lib/github/installation";
import { reportedHarnesses } from "@/lib/machine";
import { modalEnvConfigured, modalSecretStore } from "@/lib/modal-secrets";
import {
  addRepository as add,
  forgetSecretNames,
  listAddable,
  rebuildRepoImage as rebuild,
  recordSecretNames,
  removeRepoSecret,
  retryOnboarding as retry,
  saveRepoSecrets as saveSecrets,
  writeNewRepository,
  writeRepoRequest,
  type SecretsInput,
} from "@/lib/repo-onboarding";
import {
  makeDefaultRepo,
  readRegistry,
  saveRepository as save,
  writeDefaultRepo,
  writeRepository,
  type DefaultRepoInput,
  type RepositoryInput,
} from "@/lib/repositories";
import { syncPanelLabels } from "@/lib/sources";

const user = panelUser;
const registry = () => readRegistry(db);
const installable = () => installationRepos();
const request = (kind: "onboard_repo" | "rebuild_repo_image", repo: string) => writeRepoRequest(db, kind, repo, new Date());

export async function saveRepository(input: RepositoryInput) {
  return save(
    {
      user,
      registry,
      harnesses: async () => reportedHarnesses(await db.select().from(machines), Date.now()),
      branchExists: (repo, branch) => branchExists(repo as RepoName, branch),
      save: (choice, by) => writeRepository(db, choice, by, new Date()),
    },
    input,
  );
}

export async function makeDefaultRepository(input: DefaultRepoInput) {
  return makeDefaultRepo({ user, registry, save: (repo, by) => writeDefaultRepo(db, repo, by, new Date()) }, input);
}

export async function addableRepositories() {
  return listAddable({ user, registry, installable });
}

export async function addRepository(input: { repo: string; project?: string }) {
  return add({ user, registry, installable, create: (repo, by, project) => writeNewRepository(db, repo, by, new Date(), project), syncLabels: syncPanelLabels }, input);
}

export async function saveRepositorySecrets(input: SecretsInput) {
  return saveSecrets(
    {
      user,
      registry,
      modalConfigured: () => modalEnvConfigured(),
      upsert: (name, entries) => modalSecretStore().upsert(name, entries),
      recordNames: (repo, names) => recordSecretNames(db, repo, names, new Date()),
    },
    input,
  );
}

export async function removeRepositorySecret(input: { repo: string; name: string }) {
  return removeRepoSecret(
    {
      user,
      registry,
      modalConfigured: () => modalEnvConfigured(),
      remove: (secret, names) => modalSecretStore().remove(secret, names),
      forgetNames: (repo, names) => forgetSecretNames(db, repo, names, new Date()),
    },
    input,
  );
}

export async function retryOnboarding(input: { repo: string }) {
  return retry({ user, registry, request }, input);
}

export async function rebuildRepositoryImage(input: { repo: string }) {
  return rebuild({ user, registry, request }, input);
}
