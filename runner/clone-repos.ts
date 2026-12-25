import { existsSync, mkdirSync, readdirSync, realpathSync, renameSync, rmdirSync, rmSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { baseBranch } from "../lib/base-branch";
import { loadLimits, type FactoryLimits } from "../lib/config";
import { failureReason } from "../lib/exec";
import { installationTokens, type RepoName } from "../lib/github/app";
import { localHost, type JobHost } from "../lib/host";
import { REPO_NAME } from "../lib/repo-name";
import { addT3Project, addToConfig, wireMachine } from "../lib/wire-machine";
import { checkoutRepo } from "../lib/worktrees";
import { api } from "./api";
import { CREDENTIALS, tokenEnv } from "./app-git";
import { config } from "./config";
import { factoryCheckouts } from "./ops";

// The runner takes on the repositories the panel lets this machine work in by itself, with no
// restart: those factory.repoFolders names, each in its own folder, and with factory.cloneReposInto
// every other one too. A clone that is at the folder already is used as it is; otherwise the runner
// makes it. Nothing is committed to the repository: the hooks sit in this machine's own Claude Code
// setup (lib/wire-machine.ts). The work runs beside the queue, since a clone can outlast a queue
// step, and every step looks at what is there first, so a later pass picks up one cut short.

/** A repo that failed is tried again after this, not every tick. */
export const RETRY_AFTER_MS = 5 * 60_000;

const CLONE_TIMEOUT_MS = 30 * 60_000;

type Folders = Pick<FactoryLimits, "cloneReposInto" | "repoFolders">;

/** What this reads and changes outside its own folder; regressions replace any of it. */
export const cloneRuntime = {
  /** Read from the file each time, so a folder named there counts without a restart. */
  folders: (): Folders => loadLimits(),
  host: localHost as JobHost,
  /** The enabled repositories this machine may work in, with the branch each one's jobs start from. */
  repos: async (): Promise<{ repo: string; base: string }[]> => {
    const [mine, registry] = await Promise.all([api("issues.repos"), api("repos.read")]);
    return mine.map((repo) => ({ repo, base: baseBranch(registry.find((r) => r.repo === repo)) }));
  },
  checkouts: async () => [...(await factoryCheckouts()).keys()],
  token: (repo: RepoName) => installationTokens.get(repo),
  url: (repo: string) => `https://github.com/${repo}.git`,
  wire: () => wireMachine(localHost),
  addToConfig: (path: string) => addToConfig(path),
  now: () => Date.now(),
  log: (event: string, detail: Record<string, unknown>) => console.log(JSON.stringify({ at: new Date().toISOString(), event, ...detail })),
};

let running: Promise<void> | undefined;
/** Whether this process has seen the machine's hooks in place. */
let wired = false;
/** When a repo that failed is due again, and the folder it failed at: naming another one is tried at once. */
const failedAt = new Map<string, { path: string; retryAt: number }>();
/** The last failure logged per repo, so one that lasts for days is said once. */
const said = new Map<string, string>();

function fail(repo: string, reason: string) {
  if (said.get(repo) !== reason) cloneRuntime.log("repo-clone:failed", { repo, error: reason });
  said.set(repo, reason);
}

/** Resolves once the pass under way, if any, is done. */
export const cloneReposIdle = () => running ?? Promise.resolve();

/** Regressions start each case fresh. */
export function resetCloneRepos() {
  running = undefined;
  wired = false;
  failedAt.clear();
  said.clear();
}

/** The tick's look for repos without a checkout here: starts a pass and returns at once. `added` runs when a repo can take local jobs. */
export function cloneMissingRepos(added: () => void = () => {}) {
  if (running) return;
  const folders = cloneRuntime.folders();
  if (!folders.cloneReposInto && Object.keys(folders.repoFolders).length === 0) return;
  running = pass(folders, added)
    .catch((error: unknown) => cloneRuntime.log("repo-clone:error", { error: failureReason(error) }))
    .finally(() => {
      running = undefined;
    });
}

async function pass({ cloneReposInto, repoFolders }: Folders, added: () => void) {
  // First, since a job in a checkout without the hooks would report nothing.
  if (!wired) {
    const changed = await cloneRuntime.wire();
    wired = true;
    if (changed.length > 0) cloneRuntime.log("repo-clone:wired", { changed });
  }
  const named = new Map(Object.entries(repoFolders).map(([repo, path]) => [repo.toLowerCase(), path]));
  const have = new Set((await cloneRuntime.checkouts()).map((repo) => repo.toLowerCase()));
  const repos = await cloneRuntime.repos();
  for (const repo of Object.keys(repoFolders)) {
    const known = have.has(repo.toLowerCase()) || repos.some((r) => r.repo.toLowerCase() === repo.toLowerCase());
    if (!known) fail(repo, "factory.repoFolders names it, but the panel has no enabled repository by that name for this machine");
  }
  for (const { repo, base } of repos) {
    if (have.has(repo.toLowerCase())) continue;
    // The name becomes a path, and REPO_NAME lets dots through.
    const isName = REPO_NAME.test(repo) && !repo.split("/").some((part) => /^\.+$/.test(part));
    const path = named.get(repo.toLowerCase()) ?? (cloneReposInto && isName ? join(cloneReposInto, ...repo.split("/")) : undefined);
    if (!path) continue;
    const last = failedAt.get(repo);
    if (last?.path === path && last.retryAt > cloneRuntime.now()) continue;
    // One repo that fails must not hold back the others.
    try {
      const checkout = await adopt(repo, base, resolve(path));
      said.delete(repo);
      cloneRuntime.log("repo-clone:added", { repo, path: checkout });
      added();
    } catch (error) {
      failedAt.set(repo, { path, retryAt: cloneRuntime.now() + RETRY_AFTER_MS });
      fail(repo, failureReason(error));
    }
  }
}

/** Git and its credential manager fail instead of waiting for someone to sign in. */
const UNATTENDED = { GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" };

async function adopt(repo: string, base: string, path: string) {
  if (existsSync(path) && !(statSync(path).isDirectory() && readdirSync(path).length === 0)) await checkExisting(repo, path);
  else await clone(repo, path);
  // Git and T3 print a path in full, so a short or linked one would never match theirs.
  const checkout = realpathSync.native(path);
  const git = (...args: string[]) => cloneRuntime.host.run("git", args, { cwd: checkout, env: UNATTENDED, timeoutMs: 120_000 });
  // With this machine's own login, not the App's: launches and threads fetch and push with it.
  await git("fetch", "origin", "--prune");
  await git("rev-parse", "--verify", `origin/${base}^{commit}`).catch(() => {
    throw new Error(`${repo} has no branch ${base}; set its Base branch on the Repositories page`);
  });
  await addT3Project(checkout, cloneRuntime.host);
  cloneRuntime.addToConfig(checkout);
  // The config file was read at startup; the launches, the cleanup and the inventory read this list.
  config.factory.repos = [...config.factory.repos, checkout];
  return checkout;
}

/** What already is at the folder is never changed; it has to be a clone of this repo, and the clone itself. */
async function checkExisting(repo: string, path: string) {
  const dotGit = join(path, ".git");
  // Without this, git would answer for a repository further up.
  if (!existsSync(dotGit)) throw new Error(`${path} is not empty and is not a clone of ${repo}`);
  if (!statSync(dotGit).isDirectory()) throw new Error(`${path} is a worktree; name the folder of the clone it belongs to`);
  const there = await checkoutRepo(path, cloneRuntime.host);
  if (there.toLowerCase() !== repo.toLowerCase()) throw new Error(`${path} is a clone of ${there}, not ${repo}`);
}

/** Clones beside the folder first, so a clone cut short is never taken for a checkout. */
async function clone(repo: string, path: string) {
  const unfinished = join(dirname(path), `.cloning-${basename(path)}`);
  rmSync(unfinished, { recursive: true, force: true });
  mkdirSync(dirname(path), { recursive: true });
  cloneRuntime.log("repo-clone:cloning", { repo, path });
  const token = await cloneRuntime.token(repo as RepoName);
  await cloneRuntime.host.run("git", [...CREDENTIALS, "clone", "--quiet", cloneRuntime.url(repo), unfinished], { env: tokenEnv(token), timeoutMs: CLONE_TIMEOUT_MS });
  // An empty folder made for it; rmdir refuses one that has gained a file since.
  if (existsSync(path)) rmdirSync(path);
  renameSync(unfinished, path);
}
