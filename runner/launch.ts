import { dirname } from "node:path";
import { z } from "zod";
import { failureReason, type ExecError } from "../lib/exec";
import { baseBranch, DEFAULT_BASE, withBaseBranch } from "../lib/base-branch";
import type { RepoName } from "../lib/github/app";
import { HostGoneError, hosts, localHost, type JobHost } from "../lib/host";
import { BOX_LABEL } from "../lib/box-api";
import { boxHost } from "../lib/box-host";
import { boxRef, isBoxRef, jobRunStarted, startJobRun } from "../lib/box-job";
import { setupBox } from "../lib/box-setup";
import { terminateSandbox } from "../lib/modal-host";
import { withPlaybook } from "../lib/playbook";
import { launchVersion } from "../lib/playbook-version";
import { checkPushes, localScanner } from "../lib/push-check";
import { builtVersions, imageProblem, playbooksVersion, PSTACK_PLUGIN, REPO_DIR } from "../lib/sandbox";
import type { TaskKind } from "../lib/task-kinds";
import { baseImageBuild } from "./base-image";
import { modalSecretName, parseDetail, repoImage } from "../lib/onboarding";
import { RECIPE_PATH, UNMERGED_RECIPE_PATH, type Recipe } from "../lib/recipe";
import { DEFINITION_PATH, definedHarness, definitionSection, parseDefinition, quietOf, type QuietMinutes, type RepoDefinition } from "../lib/repo-definition";
import { listThreads, showThread, startThread as t3Start } from "../lib/t3-client";
import { PENDING } from "../lib/binding";
import { thisMachine } from "./heartbeat";
import type { Job, JobSource } from "../lib/sources/types";
import type { Execution } from "../lib/execution";
import type { HarnessChoice } from "../lib/settings";
import type { RepoSettingsRow } from "../db/schema";
import { launchDefaults } from "../lib/person-settings";
import { routeRepo, type Registry } from "../lib/repositories";
import type { TicketRecord } from "../lib/ticket-overrides";
import { sourceFor } from "../lib/sources";
import {
  bindThread,
  claimLaunch,
  config,
  factoryCheckouts,
  launchSettings,
  leaseCodexSlot,
  machineInFlight,
  maxJobs,
  pendingLaunches,
  prefsOf,
  recordHarness,
  recordSandbox,
  releaseLaunch,
  toLaunch,
  withLocalImages,
  type LaunchSlot,
} from "./ops";
import { boxRuntime } from "./box";
import { boxesInFlight, loginFailed, noteTokenWritten, retireSandbox, sandboxesInFlight } from "./lifecycle";
import { announceFallbacks, capabilities, overrideRuntime, planLaunch, splitByExecution } from "./overrides";
import { CodexLoginError, createJobSandbox, ingestConfig, needsCodexSlot, sandboxHarness, sandboxRuntime, setupSandbox, usableSlots, type CodexLogin } from "./sandbox";

const sh = async (host: JobHost, cmd: string, args: string[], cwd?: string) =>
  (await host.run(cmd, args, { cwd, timeoutMs: 60_000 })).stdout.trim();

/** Thrown when T3 may have created the thread even though the start did not report it. */
export class MaybeStartedError extends Error {}

export function parseThreadId(stdout: string) {
  try {
    return z.object({ threadId: z.string() }).parse(JSON.parse(stdout)).threadId;
  } catch {
    throw new MaybeStartedError(`t3 thread start printed no thread id: ${stdout.slice(0, 200)}`);
  }
}

/** `base` is the branch on origin the thread's worktree is cut from. */
export async function startThread(host: JobHost, repo: string, branch: string, title: string, message: string, { provider, model }: HarnessChoice, base = DEFAULT_BASE) {
  return parseThreadId(await t3Start(host, { project: repo, message, worktree: `origin/${base}`, branch, title, provider, model }));
}

/** T3 prepares the worktree after start returns; wait for it and confirm it sits on the freshly fetched base branch. */
async function worktreeHead(threadId: string, host: JobHost) {
  for (let i = 0; i < 30; i++) {
    const { thread } = z
      .object({ thread: z.object({ worktreePath: z.string().nullable() }) })
      .parse(await showThread(host, threadId, { timeoutMs: 60_000 }));
    if (thread.worktreePath) {
      try {
        return { path: thread.worktreePath, head: await sh(host, "git", ["rev-parse", "HEAD"], thread.worktreePath) };
      } catch {
        // The directory exists before git has finished checking it out.
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  return undefined;
}

const PENDING_STALE_MS = 120_000;
/** A sandbox launch creates, clones and starts T3 before its thread exists, so its marker stays fresh longer. */
const SANDBOX_PENDING_STALE_MS = 15 * 60_000;
/** A stale sandbox launch whose T3 still cannot answer after this is given up: the sandbox ends with any thread in it. */
const SANDBOX_GIVE_UP_MS = 45 * 60_000;

/**
 * A launch that died between starting the thread and recording it leaves a pending marker. Once
 * it is stale, look for the thread T3 made on that branch and record it, or clear the marker.
 */
async function threadBranches(checkout: string, host: JobHost) {
  const list = z.array(z.object({ threadId: z.string() })).parse(await listThreads(host, checkout, { timeoutMs: 60_000 }));
  return Promise.all(
    list.map(async ({ threadId }) => ({
      threadId,
      branch: z.object({ thread: z.object({ branch: z.string().nullable() }) }).parse(await showThread(host, threadId, { timeoutMs: 60_000 })).thread.branch,
    })),
  );
}

type PendingLaunch = Awaited<ReturnType<typeof pendingLaunches>>[number];
const inSandbox = (p: Pick<PendingLaunch, "execution" | "sandbox_id" | "codex_slot">) => p.execution === "modal" || p.execution === "box" || p.sandbox_id !== null || p.codex_slot !== null;

/** Ends a launch that made no thread: its sandbox first, so a cleared row never points at a live one. */
export async function releaseSandboxLaunch(key: string, marker: string, sandboxId: string | null, slot: string | null) {
  if (sandboxId) await retireSandbox(key, sandboxId, slot);
  await releaseLaunch(key, marker);
}

/**
 * A sandbox that is gone has no thread; one whose T3 cannot answer keeps its marker for the next
 * pass, until SANDBOX_GIVE_UP_MS. Then it ends, and any thread in it with it, so the job relaunches.
 */
async function recoverSandbox(p: PendingLaunch) {
  let found: { threadId: string } | undefined;
  if (p.sandbox_id) {
    try {
      const host = hosts.forJob(p);
      // A box has no T3 to ask; its run, if it started, is the thread, and its id is the box's.
      found = isBoxRef(p.sandbox_id) ? ((await jobRunStarted(host)) ? { threadId: p.sandbox_id } : undefined) : (await threadBranches(REPO_DIR, host)).find((b) => b.branch === p.branch);
    } catch (error) {
      if (!(error instanceof HostGoneError)) {
        const reason = error instanceof Error ? error.message.split("\n")[0] : String(error);
        if (Date.now() - markedAt(p.marker) <= SANDBOX_GIVE_UP_MS) return { key: p.key, error: reason, retry: "next pass" };
        await releaseSandboxLaunch(p.key, p.marker, p.sandbox_id, p.codex_slot);
        return { key: p.key, threadId: null, gaveUp: reason };
      }
    }
  }
  await (found ? bindThread(p.key, found.threadId) : releaseSandboxLaunch(p.key, p.marker, p.sandbox_id, p.codex_slot));
  return { key: p.key, threadId: found?.threadId ?? null };
}

const markedAt = (marker: string) => Number(marker.slice(PENDING.length));

export async function recoverPending(checkouts: ReadonlyMap<string, string>) {
  // A local pending launch whose repo left this machine's config has no project to look in; it waits for the repo to come back.
  // A sandbox launch looks in its sandbox, so it needs no checkout here.
  const stale = (await pendingLaunches()).filter(
    (p) => (inSandbox(p) || checkouts.has(p.repo)) && Date.now() - markedAt(p.marker) > (inSandbox(p) ? SANDBOX_PENDING_STALE_MS : PENDING_STALE_MS),
  );
  type Branches = Awaited<ReturnType<typeof threadBranches>>;
  const branchesByHost = new Map<JobHost, Map<string, Branches>>();
  const recovered = [];
  for (const p of stale) {
    if (inSandbox(p)) {
      recovered.push(await recoverSandbox(p));
      continue;
    }
    const host = hosts.forJob(p);
    if (!branchesByHost.has(host)) branchesByHost.set(host, new Map());
    const byRepo = branchesByHost.get(host)!;
    if (!byRepo.has(p.repo)) byRepo.set(p.repo, await threadBranches(checkouts.get(p.repo)!, host));
    const found = byRepo.get(p.repo)!.find((b) => b.branch === p.branch);
    // bindThread delivers an owed stop. Without a thread, clearing the marker leaves nothing owed.
    await (found ? bindThread(p.key, found.threadId) : releaseLaunch(p.key, p.marker));
    recovered.push({ key: p.key, threadId: found?.threadId ?? null });
  }
  return recovered;
}

export type LaunchEntry = {
  key: string;
  sandbox_id: null;
  attempt: number;
  source: JobSource;
  source_state: Job["source_state"];
  repo: string;
  branch: string;
  threadTitle: string;
  message: string;
  /** The harness this job's plan chose; a sandbox may still map it to one it has. */
  harness: HarnessChoice;
  ticket: TicketRecord | null;
  /** The repo's base branch at this launch; main when left out. */
  base?: string;
  /** The kind of work, whose playbook the message carries; the playbook version records it. */
  kind?: TaskKind | null;
  /** The message carries the agent team's playbook too; the playbook version records it. */
  team?: boolean;
  /** How long the repo's file lets a stage stay quiet; the runner's config decides without it. */
  quiet?: QuietMinutes | null;
};

/** Runs once a launch holds the job, before its thread starts. */
type Claimed = (entry: LaunchEntry) => Promise<void>;

export type LaunchDeps = {
  claim: (key: string, marker: string) => Promise<boolean>;
  start: (entry: LaunchEntry) => Promise<string>;
  bind: (key: string, threadId: string) => Promise<unknown>;
  release: (key: string, marker: string) => Promise<unknown>;
  now: () => number;
};

/**
 * Whether a failed start may still have made the thread. Only a start that never ran (ENOENT)
 * or exited non-zero with its input fully written counts as a clear failure; a timeout, a broken
 * stdin pipe or unparsable output is ambiguous, and the pending marker is kept for recovery.
 */
export function maybeStarted(error: unknown) {
  if (error instanceof MaybeStartedError) return true;
  const failure = error as ExecError;
  if (failure?.code === "ENOENT") return false;
  return Boolean(failure?.killed || failure?.stdinError);
}

/**
 * Launches each entry on its own: a failure is logged and the rest still launch. A start that
 * clearly failed releases its marker so the next pass retries it; one that timed out keeps the
 * marker for recoverPending, which attaches the thread T3 made or clears the marker.
 */
export async function launchEntries(entries: readonly LaunchEntry[], deps: LaunchDeps) {
  const results: Record<string, unknown>[] = [];
  for (const entry of entries) {
    const marker = `${PENDING}${deps.now()}`;
    if (!(await deps.claim(entry.key, marker))) continue;
    const startedAt = deps.now();
    try {
      const threadId = await deps.start(entry);
      await deps.bind(entry.key, threadId);
      results.push({ key: entry.key, threadId, branch: entry.branch, startMs: deps.now() - startedAt });
    } catch (error) {
      const timedOut = maybeStarted(error);
      if (!timedOut) await deps.release(entry.key, marker);
      results.push({
        key: entry.key,
        error: failureReason(error),
        retry: timedOut ? "after launch recovery" : "next pass",
      });
    }
  }
  return results;
}

/**
 * What the repo's file on its base branch says (lib/repo-definition.ts). A file that isn't valid
 * counts as none and is told on the issue. An outage makes the repo's jobs wait for the next pass,
 * since a run without its repo's instructions can't be given them later. A read that waiting won't
 * mend, such as a repo the App isn't installed on, counts as none, so its jobs still launch.
 */
export async function readDefinition(repo: string, base: string): Promise<{ definition: RepoDefinition; problem?: string } | { unread: string }> {
  const none: RepoDefinition = { version: 1 };
  let text: string | null;
  try {
    text = await overrideRuntime.definition(repo, base);
  } catch (error) {
    const reason = `could not read ${DEFINITION_PATH} of ${repo}: ${failureReason(error)}`;
    if (mayPass(error)) return { unread: reason };
    overrideRuntime.log("definition:unreadable", { repo, reason });
    return { definition: none };
  }
  if (text === null) return { definition: none };
  const parsed = parseDefinition(text);
  return parsed.ok ? parsed : { definition: none, problem: `${parsed.error} The run goes on without the file.` };
}

/** Whether a failed read of GitHub, direct or through the panel, is an outage or a rate limit. */
function mayPass(error: unknown) {
  const { status, code, name, message } = error as { status?: unknown; code?: unknown; name?: unknown; message?: unknown };
  if (typeof status === "number") return status >= 500 || status === 408 || status === 429 || /rate limit/i.test(String(message));
  // fetch's own failures: a timeout by name, a connection that failed by code.
  return name === "TimeoutError" || typeof code === "string";
}

/** What a claim records about the launch, wherever it runs. */
const launchedWith = (entry: LaunchEntry, execution: Execution, playbooks: string | undefined) => ({
  execution,
  ticket: entry.ticket,
  base: entry.base,
  playbooks: launchVersion(playbooks, entry.kind, undefined, entry.team),
  quiet: entry.quiet ?? null,
});

/**
 * Starts a T3 thread for every queued job no machine holds, each where its plan says: on this
 * machine or in a Modal sandbox, with the ticket's overrides over the settings. Each launch is
 * claimed with a pending marker first, so a crash or timeout after T3 created the thread can never
 * start a second one on the same branch, and another machine can never start the same job.
 */
export async function launchQueued(onWorktree: (check: Record<string, unknown>) => void = () => {}) {
  const [checkouts, registry] = await Promise.all([factoryCheckouts(), overrideRuntime.registry()]);
  // A registered repo without a checkout here can still launch in a Modal sandbox, which clones it from GitHub.
  const repos = [...new Set([...checkouts.keys(), ...registry.map((r) => r.repo)])];
  if (repos.length === 0) return [];
  const recovered = await recoverPending(checkouts);
  const machine = await thisMachine();
  const [inFlight, maxInFlight] = await Promise.all([machineInFlight(machine.id), maxJobs(machine.id)]);
  if (inFlight >= maxInFlight) return recovered;
  const queued = (await toLaunch(machine.id)).filter(({ repo }) => repos.includes(repo));
  if (queued.length === 0) return recovered;
  const slot = { id: machine.id, repos, maxInFlight };
  const [settings, harnesses, prefs] = await Promise.all([launchSettings(), overrideRuntime.harnesses(), prefsOf(queued.map((q) => q.job.person))]);
  const can = capabilities();
  const planned: (LaunchEntry & { execution: Execution })[] = [];
  const waiting: { key: string; reason: string }[] = [];
  const repoDefaults: { repo: string; problems: string[] }[] = [];
  const definitions = new Map<string, Awaited<ReturnType<typeof readDefinition>>>();
  for (const { job, ...entry } of queued) {
    const asked = sourceFor(job.source).overrides(job.source_state);
    const row = registry.find((r) => r.repo === job.repo);
    const { defaults, problems } = launchDefaults(settings, row, prefs(job.person), harnesses);
    const told = repoDefaults.flatMap((d) => d.problems);
    const fresh = problems.filter((p) => !told.includes(p));
    if (fresh.length > 0) repoDefaults.push({ repo: job.repo, problems: fresh });
    const image = repoImage(row, null);
    const modal = can.modal ?? (image.kind === "blocked" ? image.reason : null);
    // A box is made fresh for each job, so it cannot hold the secrets a repo's recipe keeps in a Modal secret.
    const box = can.box ?? ((parseDetail(row?.onboarding_detail).secretsSet ?? []).length > 0 ? "this repo keeps secrets only a cloud sandbox can hold" : null);
    const base = baseBranch(row);
    if (!definitions.has(job.repo)) definitions.set(job.repo, await readDefinition(job.repo, base));
    const read = definitions.get(job.repo)!;
    if ("unread" in read) {
      waiting.push({ key: entry.key, reason: read.unread });
      continue;
    }
    const named = definedHarness(read.definition, defaults.harness, harnesses);
    const plan = planLaunch(asked, { ...defaults, harness: named.harness }, harnesses, { ...can, modal, box, checkout: checkouts.has(job.repo) }, job.agent_team?.writer);
    switch (plan.kind) {
      case "launch": {
        // The claim routed the job already; a Repository label that could not apply is told like any other fallback.
        const routed = routeRepo(asked, registry).problem;
        // A harness the file couldn't give is worth telling only where the job didn't get another one anyway.
        const missed = plan.harness.provider === named.harness.provider && plan.harness.model === named.harness.model ? named.problem : undefined;
        const told = [routed, read.problem, missed].filter((note) => note !== undefined);
        const ticket = told.length > 0 ? { ...plan.ticket, notes: [...told, ...(plan.ticket?.notes ?? [])] } : plan.ticket;
        const section = definitionSection(read.definition);
        const message = withBaseBranch(entry.message, row?.base_branch);
        planned.push({ ...entry, message: section ? `${message}\n\n${section}` : message, harness: plan.harness, ticket, execution: plan.execution, base, quiet: quietOf(read.definition) });
        break;
      }
      case "wait":
        waiting.push({ key: entry.key, reason: plan.reason });
        break;
      default: {
        const never: never = plan;
        throw new Error(`unknown plan ${String(never)}`);
      }
    }
  }
  if (waiting.length > 0) overrideRuntime.log("override:waiting", { waiting });
  if (repoDefaults.length > 0) overrideRuntime.log("repo:default-skipped", { repos: repoDefaults });
  const noCheckout = planned.filter((p) => p.execution === "modal" && !checkouts.has(p.repo) && !p.ticket?.execution).map((p) => p.key);
  if (noCheckout.length > 0) overrideRuntime.log("repo:no-checkout", { modal: noCheckout });
  const jobs = new Map(queued.map((q) => [q.key, q.job]));
  const claimed: Claimed = (entry) => announceFallbacks(jobs.get(entry.key)!, entry.ticket);
  const { local, modal, box } = splitByExecution(planned);
  return [
    ...recovered,
    ...(local.length > 0 ? await launchLocal(local, checkouts, slot, claimed, onWorktree) : []),
    ...(modal.length > 0 ? await launchInSandboxes(modal, slot, claimed, registry) : []),
    ...(box.length > 0 ? await launchInBoxes(box, slot, claimed, registry) : []),
  ];
}

/** The commit each repo's base branch is at after a fetch. A repo that can't be fetched, or lacks the branch, fails alone. */
export async function fetchBases(entries: readonly LaunchEntry[], checkouts: ReadonlyMap<string, string>, host: JobHost = localHost) {
  const origins = new Map<string, string>();
  const failed = new Map<string, string>();
  for (const { repo, base = DEFAULT_BASE } of new Map(entries.map((entry) => [entry.repo, entry])).values()) {
    const checkout = checkouts.get(repo)!;
    try {
      await sh(host, "git", ["fetch", "origin", "--prune"], checkout);
      origins.set(repo, await sh(host, "git", ["rev-parse", "--verify", `origin/${base}^{commit}`], checkout));
    } catch (error) {
      failed.set(repo, `could not read origin/${base} of ${repo}: ${failureReason(error)}`);
    }
  }
  return { origins, failed };
}

/** In this machine's checkout of the job's repo, on a worktree cut from its freshly fetched base branch. */
async function launchLocal(
  asked: readonly LaunchEntry[],
  checkouts: ReadonlyMap<string, string>,
  slot: LaunchSlot,
  claimed: Claimed,
  onWorktree: (check: Record<string, unknown>) => void,
) {
  const { origins, failed } = await fetchBases(asked, checkouts);
  const pending = asked.filter((entry) => origins.has(entry.repo));
  const unfetched = asked.flatMap((entry) => (failed.has(entry.repo) ? [{ key: entry.key, error: failed.get(entry.repo)!, retry: "next pass" }] : []));
  const byKey = new Map(pending.map((entry) => [entry.key, entry]));
  const launched = await launchEntries(pending, {
    async claim(key, marker) {
      const entry = byKey.get(key)!;
      if (!(await claimLaunch(key, marker, slot, entry.harness, launchedWith(entry, "local", playbooksVersion())))) return false;
      await claimed(entry);
      return true;
    },
    // After the claim, so a job another machine wins downloads nothing here.
    start: async (entry) => {
      const host = hosts.forJob(entry);
      const checkout = checkouts.get(entry.repo)!;
      await checkPushes(host, entry.repo, checkout, localScanner(), overrideRuntime.log);
      const message = await withPlaybook(await withLocalImages(entry, entry.message), "local", host, checkout, entry.base);
      return startThread(host, checkout, entry.branch, entry.threadTitle, message, entry.harness, entry.base);
    },
    bind: bindThread,
    release: releaseLaunch,
    now: Date.now,
  });
  // Diagnostic only and up to 30 s per thread, so it runs off the runner's queue.
  for (const result of launched) {
    if (typeof result.threadId !== "string") continue;
    const entry = pending.find((e) => e.key === result.key)!;
    const origin = origins.get(entry.repo)!;
    void worktreeHead(result.threadId, hosts.forJob(entry))
      .then((tree) => onWorktree({ key: result.key, worktree: tree?.path, freshFromOrigin: tree ? tree.head === origin : undefined, base: entry.base, originBase: origin.slice(0, 7) }))
      .catch((error: unknown) => onWorktree({ key: result.key, error: String(error) }));
  }
  return [...launched, ...unfetched];
}

/** Thrown for a setup step that failed before T3 was asked for a thread, so no thread can exist. */
class SandboxSetupError extends Error {}

/**
 * One Modal sandbox per job, at most maxParallel at once; a job on Codex also holds its own Codex
 * login slot. A launch records the sandbox and the slot on the job before anything runs in it, so a
 * crash leaves them findable. A failure before the thread start ends the sandbox and frees the slot; a start
 * that may have made the thread keeps both for launch recovery, which asks the sandbox's T3.
 */
/**
 * Where a repo's sandbox starts: its warm image when that fits the base, so the repo is cloned and
 * set up already, else the base image. A recipe's secrets come along as the repo's Modal secret.
 */
export type SandboxStart = { imageId: string; namedSecrets: string[]; warm?: { setup: readonly string[] }; outdated?: string } | { blocked: string };

export function sandboxStart(row: RepoSettingsRow | undefined, base: { imageId: string; builtAt: string; versions: ReturnType<typeof builtVersions> }): SandboxStart {
  const choice = repoImage(row, { versions: base.versions, builtAt: base.builtAt });
  const detail = parseDetail(row?.onboarding_detail);
  const namedSecrets = row && (detail.secretsSet ?? []).length > 0 ? [modalSecretName(row.repo)] : [];
  switch (choice.kind) {
    case "warm":
      return { imageId: choice.imageId, warm: { setup: detail.recipe?.setup ?? [] }, namedSecrets };
    case "base":
      return { imageId: base.imageId, namedSecrets, ...(choice.outdated && { outdated: choice.outdated }) };
    case "blocked":
      return { blocked: choice.reason };
    default: {
      const never: never = choice;
      throw new Error(`unknown image choice ${String(never)}`);
    }
  }
}

/** The recipe a job's worktree lacks because it is not on the base branch yet; null when that has it or there is none. */
export function unmergedRecipe(row: RepoSettingsRow | undefined): Recipe | null {
  const detail = parseDetail(row?.onboarding_detail);
  if (!detail.recipe) return null;
  switch (detail.recipeSource) {
    case "committed":
      return null;
    case "agent":
    case undefined:
      return detail.recipe;
    default: {
      const never: never = detail.recipeSource;
      throw new Error(`unknown recipe source ${String(never)}`);
    }
  }
}

/**
 * A repo with a recipe tells the thread where its setup lives, since the thread's worktree starts
 * bare. One only on the onboarding PR is spelled out, since the worktree, cut from the base branch, has none.
 */
export function withRecipeNote(message: string, row: RepoSettingsRow | undefined) {
  const detail = parseDetail(row?.onboarding_detail);
  if (!detail.recipe) return message;
  const unmerged = unmergedRecipe(row);
  if (!unmerged) return `${message}\n\nThis repository's setup recipe is ${RECIPE_PATH}: run its setup commands in your worktree before anything else, and use its checks to verify.`;
  const checks = Object.entries(unmerged.checks ?? {});
  return [
    message,
    "",
    `This repository's setup recipe is not on ${baseBranch(row)} yet${detail.recipePr ? ` (it waits in ${detail.recipePr})` : ""}, so your worktree has no ${RECIPE_PATH}. Run these setup commands in your worktree before anything else:`,
    ...unmerged.setup.map((command) => `    ${command}`),
    ...(checks.length > 0 ? ["", "Verify with these checks; factory-verify runs the same ones:", ...checks.map(([name, command]) => `    ${name}: ${command}`)] : []),
  ].join("\n");
}

/**
 * One Box per job, at most factory.box.maxParallel at once. The box holds no T3: Claude Code runs in it
 * as one background `claude -p` (lib/box-agent.ts), whose box id is the job's thread id. A launch
 * records the box on the job before anything runs in it, so a crash leaves it findable. A failure
 * before the run starts ends the box; a start that may have started the run keeps it for launch recovery.
 */
export async function launchInBoxes(pending: readonly LaunchEntry[], slot: LaunchSlot, claimed: Claimed = async () => {}, registry: Registry = []) {
  const limits = config.factory.box;
  const runtime = boxRuntime;
  const claudeToken = sandboxRuntime.claudeToken();
  const byKey = new Map(pending.map((entry) => [entry.key, entry]));
  const markers = new Map<string, string>();
  let room = limits.maxParallel - (await boxesInFlight(slot.id));
  return launchEntries(pending, {
    async claim(key, marker) {
      if (room <= 0) return false;
      const entry = byKey.get(key)!;
      if (!(await claimLaunch(key, marker, slot, entry.harness, launchedWith(entry, "box", playbooksVersion())))) return false;
      room--;
      markers.set(key, marker);
      await claimed(entry);
      return true;
    },
    async start(entry) {
      const marker = markers.get(entry.key)!;
      const row = registry.find((r) => r.repo === entry.repo);
      let host: JobHost;
      let boxId: string;
      let message: string;
      try {
        const api = runtime.api();
        const created = await api.create({ labels: [BOX_LABEL, `job:${entry.key}`], size: limits.size, env: claudeToken ? { CLAUDE_CODE_OAUTH_TOKEN: claudeToken } : {} });
        boxId = created.id;
        try {
          await recordSandbox(entry.key, marker, boxRef(created.id));
        } catch (error) {
          await api.delete(created.id);
          throw error;
        }
        host = boxHost(created.id, api);
        const paths = await setupBox(host, {
          bundles: await runtime.bundles(),
          playbooks: runtime.playbooks(),
          ingest: { ingestUrl: config.ingestUrl, secret: config.secret },
          githubToken: await sandboxRuntime.githubToken(entry.repo as RepoName),
          repo: entry.repo,
          ...(entry.base && { base: entry.base }),
          branch: entry.branch,
          pstack: { repo: config.factory.sandbox.pstack.repo, commit: config.factory.sandbox.pstack.commit, plugin: PSTACK_PLUGIN },
        });
        noteTokenWritten(boxRef(created.id));
        // The recipe's setup commands run in the box as the agent's first step, which the message tells it to do.
        message = await withPlaybook(withRecipeNote(entry.message, row), "box", host, paths.repoDir, entry.base);
      } catch (error) {
        throw new SandboxSetupError(`box setup failed: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`);
      }
      // Outside the setup guard: a start that timed out may have started the run, and launch recovery looks in the box.
      await startJobRun(host, message, { model: entry.harness.model, maxUsd: limits.maxUsd });
      return boxRef(boxId);
    },
    bind: bindThread,
    release: async (key, marker) => {
      const [row] = (await pendingLaunches()).filter((p) => p.key === key && p.marker === marker);
      await releaseSandboxLaunch(key, marker, row?.sandbox_id ?? null, null);
      room++;
    },
    now: Date.now,
  });
}

export async function launchInSandboxes(pending: readonly LaunchEntry[], slot: LaunchSlot, claimed: Claimed = async () => {}, registry: Registry = []) {
  const limits = config.factory.sandbox;
  const runtime = sandboxRuntime;
  const image = runtime.image();
  const problem = imageProblem(image, limits);
  if (problem || !image) {
    const build = baseImageBuild();
    runtime.log("sandbox:no-image", { queued: pending.map((e) => e.key), reason: problem, ...(build && { build }) });
    return [];
  }
  const base = { imageId: image.imageId, builtAt: image.builtAt, versions: builtVersions(image) };
  const starts = new Map(pending.map((entry) => [entry.key, sandboxStart(registry.find((r) => r.repo === entry.repo), base)]));
  const claudeToken = runtime.claudeToken();
  const byKey = new Map(pending.map((entry) => [entry.key, entry]));
  let room = limits.maxParallel - (await sandboxesInFlight(slot.id));
  const leases = new Map<string, { marker: string; slot: string | null; choice: HarnessChoice }>();
  const loginOf = (slot: string): CodexLogin => ({ slot, auth: runtime.slotAuth(slot) });
  return launchEntries(pending, {
    async claim(key, marker) {
      if (room <= 0) return false;
      const entry = byKey.get(key)!;
      const start = starts.get(key)!;
      if ("blocked" in start) {
        runtime.log("sandbox:repo-not-ready", { key, reason: start.blocked });
        return false;
      }
      if (start.outdated) runtime.log("sandbox:warm-image-outdated", { key, repo: entry.repo, reason: start.outdated });
      const { choice, fallback } = sandboxHarness(entry.harness, runtime.driverOf(entry.harness.provider), Boolean(claudeToken), limits.codexModel);
      if (!(await claimLaunch(key, marker, slot, choice, launchedWith(entry, "modal", base.versions.playbooks)))) return false;
      const codexSlot = needsCodexSlot(choice.provider) ? await leaseCodexSlot(key, marker, usableSlots(limits)) : null;
      if (codexSlot === undefined) {
        await releaseLaunch(key, marker);
        runtime.log("sandbox:no-slot", { key, slots: limits.codexSlots.length });
        return false;
      }
      room--;
      leases.set(key, { marker, slot: codexSlot, choice });
      if (fallback) runtime.log("sandbox:harness-fallback", { key, reason: fallback });
      await claimed(entry);
      return true;
    },
    async start(entry) {
      const lease = leases.get(entry.key)!;
      const start = starts.get(entry.key)!;
      if ("blocked" in start) throw new SandboxSetupError(start.blocked);
      let host: JobHost;
      let ran: HarnessChoice;
      try {
        const codex = lease.slot ? loginOf(lease.slot) : null;
        const githubToken = await runtime.githubToken(entry.repo as RepoName);
        const created = await createJobSandbox({
          key: entry.key,
          attempt: entry.attempt,
          label: config.factory.label,
          machineId: slot.id,
          imageId: start.imageId,
          limits,
          claudeToken,
          namedSecrets: start.namedSecrets,
        });
        try {
          await recordSandbox(entry.key, lease.marker, created.sandboxId);
        } catch (error) {
          await terminateSandbox(created.sandboxId);
          throw error;
        }
        host = created.host;
        const setup = {
          repo: entry.repo,
          base: registry.find((r) => r.repo === entry.repo)?.base_branch ?? null,
          choice: lease.choice,
          hasClaude: Boolean(claudeToken),
          codex,
          leaseCodex: async () => {
            const leased = await leaseCodexSlot(entry.key, lease.marker, usableSlots(limits));
            return leased ? loginOf(leased) : undefined;
          },
          githubToken,
          ingest: ingestConfig(config),
          job: { key: entry.key, attempt: entry.attempt },
          ...(start.warm && { warm: start.warm }),
        };
        const outcome = await setupSandbox(host, setup, limits.codexModel);
        noteTokenWritten(created.sandboxId);
        const unmerged = unmergedRecipe(registry.find((r) => r.repo === entry.repo));
        if (unmerged) {
          await host.run("mkdir", ["-p", dirname(UNMERGED_RECIPE_PATH)], { timeoutMs: 30_000 });
          await host.writeFile(UNMERGED_RECIPE_PATH, JSON.stringify(unmerged));
        }
        ran = outcome.choice;
        if (outcome.fallback) {
          await recordHarness(entry.key, lease.marker, ran);
          runtime.log("sandbox:harness-fallback", { key: entry.key, reason: outcome.fallback });
        }
      } catch (error) {
        if (error instanceof CodexLoginError) await loginFailed(entry.key, error.slot);
        throw new SandboxSetupError(`sandbox setup failed: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`);
      }
      // Images stay on this machine for now; the thread gets the issue text with their links.
      const message = await withPlaybook(withRecipeNote(entry.message, registry.find((r) => r.repo === entry.repo)), "modal", host, REPO_DIR, entry.base);
      return startThread(host, REPO_DIR, entry.branch, entry.threadTitle, message, ran, entry.base);
    },
    bind: bindThread,
    release: async (key, marker) => {
      const [row] = (await pendingLaunches()).filter((p) => p.key === key && p.marker === marker);
      await releaseSandboxLaunch(key, marker, row?.sandbox_id ?? null, row?.codex_slot ?? null);
      room++;
    },
    now: Date.now,
  });
}
