import type { JobRow } from "../db/schema";
import { bindingOf, stopOwed, stopping } from "../lib/binding";
import type { RepoName } from "../lib/github/app";
import { HostGoneError, hosts, isHibernated, WakeDeferredError, type HostedJob, type JobHost } from "../lib/host";
import { BOX_LABEL } from "../lib/box-api";
import { boxIdOf, boxRef, isBoxRef } from "../lib/box-job";
import { reapBoxes } from "../lib/box-reaper";
import { BOX_HOME } from "../lib/box-setup";
import { stateDir } from "../lib/outbox";
import { deleteSnapshot, isModalGone, modal, modalHost, snapshotSandbox, terminateSandbox, tunnelUrl } from "../lib/modal-host";
import { modalSecretName, parseDetail } from "../lib/onboarding";
import type { InputOf } from "../lib/runner-api/ops";
import { CODEX_AUTH, T3_PORT } from "../lib/sandbox";
import { resolveExecution } from "../lib/settings";
import type { JobId } from "../lib/sources/shapes";
import { parseStop } from "../lib/stop";
import { HIBERNATED_MESSAGE, type PairingResult } from "../lib/t3-pairing";
import { api } from "./api";
import { boxHostFor, boxRuntime, writeBoxGithubToken } from "./box";
import { recordJobCodexUsage } from "./codex-usage";
import { config } from "./config";
import { thisMachine } from "./heartbeat";
import { flushSandboxOutbox } from "./outbox";
import { isolated } from "./reconcile";
import { CodexLoginError, createJobSandbox, installCodexLogin, markSlotUnusable, needsCodexSlot, pairT3, sandboxRuntime, startT3, stopT3, usableSlots, writeGithubToken } from "./sandbox";
import { threads } from "./threads";
import { verifyingKeys } from "./verify";

// What happens to a job's Modal sandbox after its launch. A sandbox bills by the second while it
// runs, idle or not, so a job that waits on the outside world gives its sandbox up:
//
//   running     sandbox_id set; the thread works, or waits in pr or waiting until it settles
//   hibernated  pr or waiting, thread settled: the login is written back, the filesystem (worktree,
//               T3's SQLite, Codex sessions) is snapshotted to sandbox_snapshot, the sandbox ends
//               and the login slot, if the job holds one, is freed
//   woken       an operation that must reach the thread (conflict send-back, answer delivery)
//               starts a sandbox from the snapshot with a freshly leased slot (Codex threads only), a fresh GitHub token
//               and a new `t3 serve`; the snapshot is deleted once it serves
//   torn down   merged or failed: the login is written back, the sandbox ends, the snapshot is
//               deleted, and sandbox_id, sandbox_snapshot and codex_slot are cleared
//
// A sandbox that hits its timeout (config sandbox.timeoutMs) is gone: its threads count as gone and
// the job follows the existing gone rules (watchdog fail, conflict fail, resume relaunch). The
// runner runs one step at a time, so a row with both sandbox_id and sandbox_snapshot set is a
// hibernate or wake that a crash cut short; it settles back to hibernated.

const HIBERNATE_STAGES = ["pr", "waiting"] as const;
const TERMINAL_STAGES = ["merged", "failed"] as const;
export const TOKEN_REFRESH_MS = 40 * 60_000;
export const REAP_EVERY_MS = 5 * 60_000;

const log = (event: string, detail: Record<string, unknown>) => sandboxRuntime.log(event, detail);
/** The outbox state dir in a box, where the hooks and the MCP server write as the box's user. */
const BOX_STATE_DIR = stateDir(BOX_HOME, {});
const message = (error: unknown) => (error instanceof Error ? error.message.split("\n")[0] : String(error));

/** When each running sandbox last got a GitHub token; unknown after a restart, which refreshes at once. */
const tokenWrites = new Map<string, number>();
export const noteTokenWritten = (sandboxId: string, at = Date.now()) => void tokenWrites.set(sandboxId, at);
/** When this runner last woke each job, so a job it just woke is not put straight back to sleep. */
const wokenAt = new Map<string, number>();

/** Wakes between their room check and recording their sandbox, which the database cannot count yet. */
let waking = 0;

/**
 * What counts against factory.sandbox.maxParallel on this machine: every job whose sandbox Modal
 * still runs, in any stage, every sandbox launch still setting up, and every wake under way. A
 * hibernated job, or one whose sandbox is gone but whose id stays so its thread reads as gone,
 * holds no room.
 */
export async function sandboxesInFlight(machineId: string) {
  const [holding, launching] = await Promise.all([
    api("jobs.find", { held: "mine", set: ["sandbox_id"] }, machineId),
    api("jobs.find", { held: "mine", unset: ["sandbox_id"], is: ["pendingLaunch"] }, machineId),
  ]);
  const rows = [...holding.filter((r) => !isBoxRef(r.sandbox_id)), ...launching.filter((r) => r.execution === "modal" || r.codex_slot !== null)];
  const ids = rows.flatMap((r) => (r.sandbox_id ? [r.sandbox_id] : []));
  const running = ids.length > 0 ? new Set((await modal.api.list(config.factory.sandbox.appName, { label: config.factory.label })).map((s) => s.sandboxId)) : new Set<string>();
  return rows.filter((r) => !r.sandbox_id || running.has(r.sandbox_id)).length + waking;
}

/**
 * What counts against factory.box.maxParallel on this machine: every job holding a Box that still
 * exists, and every Box launch still setting up. A box that is gone, but whose id stays so its thread
 * reads as gone, holds no room.
 */
export async function boxesInFlight(machineId: string) {
  const [holding, launching] = await Promise.all([
    api("jobs.find", { held: "mine", set: ["sandbox_id"] }, machineId),
    api("jobs.find", { held: "mine", unset: ["sandbox_id"], is: ["pendingLaunch"] }, machineId),
  ]);
  const boxes = holding.filter((r) => isBoxRef(r.sandbox_id));
  const live = boxes.length > 0 ? new Set((await boxRuntime.api().list(BOX_LABEL)).map((b) => boxRef(b.id))) : new Set<string>();
  return boxes.filter((r) => live.has(r.sandbox_id!)).length + launching.filter((r) => r.execution === "box").length;
}

/** Runs a step per job, so one failure does not hold back the rest. */
async function each<T extends { key: string }>(rows: readonly T[], step: (row: T) => Promise<string | undefined>) {
  const done: string[] = [];
  const errors: { key: string; error: string }[] = [];
  for (const row of rows) {
    try {
      const outcome = await step(row);
      if (outcome) done.push(`${row.key}:${outcome}`);
    } catch (error) {
      errors.push({ key: row.key, error: message(error) });
    }
  }
  return errors.length > 0 ? { done, errors } : done;
}

/** Of these slots, the ones a job or an onboarding run holds; see codex_slot_leases in db/schema.ts. */
export const leasedSlots = async (slots: readonly string[]) => new Set(await api("slots.leased", [...slots]));

/**
 * Releases leases no job's codex_slot and no onboarding run's slot records, such as one a runner
 * that leased before recording its run left behind when it died in between.
 */
export async function releaseOrphanLeases(now = Date.now()) {
  const released = await api("slots.releaseOrphans", { at: new Date(now) });
  for (const lease of released) log("sandbox:orphan-lease-released", lease);
  return released.map((lease) => lease.slot);
}

type SlotHolder = Omit<InputOf<"jobs.leaseSlot">, "slots">;

/** Leases a free login slot to the job, atomic against every other holder; undefined when every slot is held or the job no longer matches. */
export const leaseSlot = async (job: SlotHolder, slots: readonly string[]) => (await api("jobs.leaseSlot", { ...job, slots: [...slots] })) ?? undefined;

const isJsonObject = (text: string) => {
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed);
  } catch {
    return false;
  }
};

/**
 * Codex refreshes its ChatGPT tokens in the sandbox, and the old refresh token stops working, so
 * the slot gets the sandbox's auth.json back whenever it differs. A sandbox already gone has
 * nothing to give; that is logged and the caller goes on. The contents are never logged.
 */
export async function writeBackLogin(key: string, sandboxId: string, slot: string | null) {
  if (!slot) return "no slot";
  let text: string | null;
  try {
    text = await modalHost(sandboxId).readFile(CODEX_AUTH);
  } catch (error) {
    if (!(error instanceof HostGoneError)) throw error;
    log("sandbox:login-writeback-skipped", { key, slot, reason: "the sandbox is gone" });
    return "gone";
  }
  if (text === null || !isJsonObject(text)) return "missing";
  let current: string | null = null;
  try {
    current = sandboxRuntime.slotAuth(slot);
  } catch {
    // A slot whose file went missing gets the sandbox's login.
  }
  if (text === current) return "unchanged";
  sandboxRuntime.writeSlotAuth(slot, text);
  log("sandbox:login-written-back", { key, slot });
  return "written";
}

/** Every end of a job's sandbox: undelivered reports and the login leave it first. */
export async function retireSandbox(key: string, sandboxId: string, slot: string | null) {
  if (isBoxRef(sandboxId)) {
    await flushSandboxOutbox(key, boxHostFor(sandboxId), BOX_STATE_DIR);
    await boxRuntime.api().delete(boxIdOf(sandboxId));
    tokenWrites.delete(sandboxId);
    return;
  }
  await flushSandboxOutbox(key, modalHost(sandboxId));
  await writeBackLogin(key, sandboxId, slot);
  await terminateSandbox(sandboxId);
  tokenWrites.delete(sandboxId);
}

/** A slot whose login Codex refused: skipped from now on, and the job's audit log says so. */
export async function loginFailed(key: string, slot: string) {
  markSlotUnusable(slot, "codex login status reported no login in a sandbox");
  const [job] = await api("jobs.find", { keys: [key] });
  if (job) {
    await api("jobs.audit", {
      id: job.id,
      row: {
        at: new Date(),
        actor: `runner ${(await thisMachine()).name}`,
        action: "sandbox_login_failed",
        target: slot,
        head_sha: "",
        result: "error",
        detail: `Codex is not logged in with ${slot}; the slot is skipped until it logs in again.`,
      },
    });
  }
  log("sandbox:login-failed", { key, slot });
}

type SandboxRow = Pick<JobRow, "key" | "sandbox_id" | "sandbox_snapshot" | "codex_slot" | "t3_thread_id" | "stage" | "stop_event_id" | "stop_sent_to"> &
  Partial<Pick<JobRow, "stop">>;

/** Throws unless Modal no longer runs anything in the sandbox: a command there must find it gone. */
async function verifyGone(sandboxId: string) {
  if (isBoxRef(sandboxId)) {
    if ((await boxRuntime.api().get(boxIdOf(sandboxId))) === null) return;
    throw new Error(`box ${sandboxId} still exists after it was deleted`);
  }
  try {
    await modalHost(sandboxId).exists("/");
  } catch (error) {
    if (error instanceof HostGoneError) return;
    throw error;
  }
  throw new Error(`sandbox ${sandboxId} still answers after it was terminated`);
}

/**
 * Ends everything the job's sandbox holds: the running sandbox, its snapshot and its slot. A stop
 * still owed to the thread is settled too, since the thread ended with the sandbox. A stop on its
 * way records the termination once Modal no longer answers for the sandbox; runner/stops.ts then
 * confirms it. Idempotent.
 */
export async function teardownSandbox(row: SandboxRow) {
  if (!row.sandbox_id && !row.sandbox_snapshot && !row.codex_slot) return;
  if (row.sandbox_id) {
    if (!isBoxRef(row.sandbox_id)) await recordJobCodexUsage(row.key, modalHost(row.sandbox_id));
    await retireSandbox(row.key, row.sandbox_id, row.codex_slot);
  }
  const stop = stopping(row) ? parseStop(row.stop) : null;
  if (row.sandbox_id && stop) await verifyGone(row.sandbox_id);
  if (row.sandbox_snapshot) await deleteSnapshot(row.sandbox_snapshot);
  const threadEnded = stopOwed(row) && bindingOf(row.t3_thread_id) === "bound";
  const ended = row.sandbox_id ? `Ended ${isBoxRef(row.sandbox_id) ? "box" : "cloud sandbox"} ${row.sandbox_id}; it no longer runs.` : "The sandbox was already hibernated; its snapshot is deleted.";
  await api("jobs.patch", {
    key: row.key,
    expect: { sandbox_id: row.sandbox_id, sandbox_snapshot: row.sandbox_snapshot },
    set: {
      sandbox_id: null,
      sandbox_snapshot: null,
      codex_slot: null,
      ...(threadEnded && { stop_sent_to: row.t3_thread_id }),
      ...(stop && { stop: { ...stop, how: "terminate" as const, step: ended } }),
    },
  });
  log("sandbox:torn-down", { key: row.key, sandbox: row.sandbox_id, snapshot: Boolean(row.sandbox_snapshot) });
}

/** Merged and failed jobs give back their sandbox, snapshot and slot. A pending launch is left to launch recovery. */
export async function teardownFinished() {
  const rows = await api("jobs.find", { held: "mine", stages: TERMINAL_STAGES, is: ["holdsSandbox", "noPendingLaunch"] });
  return each(rows, async (row) => (await teardownSandbox(row), "torn down"));
}

/** A hibernate or wake that a crash cut short: the snapshot is kept and the sandbox ends. */
export async function settleInterrupted() {
  const rows = await api("jobs.find", { held: "mine", set: ["sandbox_id", "sandbox_snapshot"], is: ["noPendingLaunch"] });
  return each(rows, async (row) => {
    await retireSandbox(row.key, row.sandbox_id!, row.codex_slot);
    await api("jobs.patch", { key: row.key, expect: { sandbox_id: row.sandbox_id }, set: { sandbox_id: null, codex_slot: null } });
    return "settled";
  });
}

/**
 * Snapshots and ends the sandbox of each job that waits in pr or waiting with a settled thread,
 * after hibernateAfterMinutes. A stop still owed is delivered first. A thread already gone has
 * nothing worth keeping: its sandbox ends and its slot is freed, and sandbox_id stays so the job
 * keeps reading as gone.
 */
export async function hibernateIdle(now = Date.now()) {
  const graceMs = config.factory.sandbox.hibernateAfterMinutes * 60_000;
  const rows = await api("jobs.find", { held: "mine", stages: HIBERNATE_STAGES, set: ["sandbox_id", "t3_thread_id"], unset: ["sandbox_snapshot"], is: ["noPendingLaunch"] });
  const verifying = verifyingKeys();
  return each(rows, async (row) => {
    // A box never hibernates: it has no snapshot to wake from, and a finished run costs it nothing.
    if (isBoxRef(row.sandbox_id) || stopOwed(row) || verifying.has(row.key)) return undefined;
    const quietSince = Math.max(row.stage_at?.getTime() ?? row.updated_at.getTime(), wokenAt.get(row.key) ?? 0);
    if (now - quietSince < graceMs) return undefined;
    const sandboxId = row.sandbox_id!;
    const host = modalHost(sandboxId);
    const state = await threads.state(row.t3_thread_id, host);
    if (state === "running") return undefined;
    if (state === "gone") {
      await recordJobCodexUsage(row.key, host);
      await retireSandbox(row.key, sandboxId, row.codex_slot);
      await api("jobs.patch", { key: row.key, expect: { sandbox_id: sandboxId }, set: { codex_slot: null } });
      return row.codex_slot ? "gone, slot freed" : undefined;
    }
    // Whatever stays undelivered is in the snapshot, and the wake flushes it. A report delivered
    // now may have moved the job on, and then it is not idle.
    if ((await flushSandboxOutbox(row.key, host))?.delivered) {
      const [current] = await api("jobs.find", { keys: [row.key] });
      if (current?.stage !== row.stage) return undefined;
    }
    // Reconcile skips a hibernated job, so its usage so far is recorded while the sandbox runs.
    await recordJobCodexUsage(row.key, host);
    await writeBackLogin(row.key, sandboxId, row.codex_slot);
    await stopT3(host);
    let imageId: string;
    try {
      imageId = await snapshotSandbox(sandboxId, config.factory.sandbox.snapshotTtlDays * 86_400_000);
    } catch (error) {
      if (!(error instanceof HostGoneError)) await startT3(host).catch(() => {});
      throw error;
    }
    const kept = await api("jobs.patch", { key: row.key, expect: { sandbox_id: sandboxId, sandbox_snapshot: null }, set: { sandbox_snapshot: imageId } });
    if (!kept) {
      await deleteSnapshot(imageId);
      return undefined;
    }
    await terminateSandbox(sandboxId);
    tokenWrites.delete(sandboxId);
    await api("jobs.patch", { key: row.key, expect: { sandbox_id: sandboxId }, set: { sandbox_id: null, codex_slot: null } });
    log("sandbox:hibernated", { key: row.key, sandbox: sandboxId, stage: row.stage });
    return "hibernated";
  });
}

/**
 * Starts a hibernated job's sandbox again from its snapshot, with a freshly leased slot for a Codex thread, a fresh
 * GitHub token and a serving T3, and returns its host. A failure ends the new sandbox and frees the
 * slot, keeping the snapshot for the next try; a slot whose login fails is marked unusable. A
 * snapshot Modal no longer has throws HostGoneError, so the thread counts as gone.
 */
export async function wakeJob(job: HostedJob): Promise<JobHost> {
  let [row] = await api("jobs.find", { keys: [job.key] });
  if (row?.sandbox_id && row.sandbox_snapshot) {
    await settleInterrupted();
    [row] = await api("jobs.find", { keys: [job.key] });
  }
  if (!row) throw new Error(`No claimed job ${job.key}`);
  if (!isHibernated(row)) return hosts.forJob(row);
  const snapshot = row.sandbox_snapshot!;
  const limits = config.factory.sandbox;
  const asleep = { key: row.key, expect: { sandbox_snapshot: snapshot, sandbox_id: null } };
  // Counted before the check, so wakes that overlap each see the other.
  waking++;
  try {
    const inFlight = (await sandboxesInFlight((await thisMachine()).id)) - 1;
    if (inFlight >= limits.maxParallel) throw new WakeDeferredError(`${row.key} waits to wake: ${inFlight} sandboxes already run here (factory.sandbox.maxParallel ${limits.maxParallel})`);
    return await wakeInRoom(row, snapshot, asleep);
  } finally {
    waking--;
  }
}

async function wakeInRoom(row: JobRow, snapshot: string, asleep: SlotHolder): Promise<JobHost> {
  const limits = config.factory.sandbox;
  const slot = needsCodexSlot(row.provider) ? await leaseSlot(asleep, usableSlots(limits)) : null;
  if (slot === undefined) throw new WakeDeferredError(`no free Codex login slot to wake ${row.key}`);
  let sandboxId: string | undefined;
  try {
    const claudeToken = sandboxRuntime.claudeToken();
    const repoRow = (await api("repos.read")).find((r) => r.repo === row.repo);
    const created = await createJobSandbox({
      namedSecrets: repoRow && (parseDetail(repoRow.onboarding_detail).secretsSet ?? []).length > 0 ? [modalSecretName(row.repo)] : [],
      key: row.key,
      attempt: row.attempt,
      label: config.factory.label,
      machineId: (await thisMachine()).id,
      imageId: snapshot,
      limits,
      claudeToken,
    }).catch((error: unknown) => {
      throw isModalGone(error) ? new HostGoneError(`${row.key}'s snapshot ${snapshot} is gone: ${message(error)}`) : error;
    });
    sandboxId = created.sandboxId;
    const recorded = await api("jobs.patch", { ...asleep, set: { sandbox_id: sandboxId } });
    if (!recorded) throw new Error(`${row.key} changed while it was being woken`);
    if (slot) await installCodexLogin(created.host, slot, sandboxRuntime.slotAuth(slot));
    await writeGithubToken(created.host, await sandboxRuntime.githubToken(row.repo as RepoName));
    noteTokenWritten(sandboxId);
    await startT3(created.host);
    await flushSandboxOutbox(row.key, created.host);
    await api("jobs.patch", { key: row.key, expect: { sandbox_id: sandboxId }, set: { sandbox_snapshot: null } });
    wokenAt.set(row.key, Date.now());
    log("sandbox:woken", { key: row.key, sandbox: sandboxId, slot });
    await deleteSnapshot(snapshot).catch((error: unknown) => log("sandbox:snapshot-delete-failed", { key: row.key, snapshot, error: message(error) }));
    return created.host;
  } catch (error) {
    if (error instanceof CodexLoginError) await loginFailed(row.key, error.slot);
    if (sandboxId) await retireSandbox(row.key, sandboxId, slot);
    await api("jobs.patch", { key: row.key, expect: { sandbox_snapshot: snapshot }, set: { sandbox_id: null, codex_slot: null } });
    throw error;
  }
}

hosts.wake = wakeJob;

/** Installation tokens last an hour: each running sandbox gets a fresh one every 40 minutes. */
export async function refreshTokens(now = Date.now()) {
  const rows = await api("jobs.find", { held: "mine", set: ["sandbox_id"] });
  const live = new Set(rows.map((r) => r.sandbox_id!));
  for (const sandboxId of tokenWrites.keys()) if (!live.has(sandboxId)) tokenWrites.delete(sandboxId);
  return each(rows, async (row) => {
    const sandboxId = row.sandbox_id!;
    const last = tokenWrites.get(sandboxId);
    if (last !== undefined && now - last < TOKEN_REFRESH_MS) return undefined;
    try {
      const token = await sandboxRuntime.githubToken(row.repo as RepoName);
      if (isBoxRef(sandboxId)) await writeBoxGithubToken(boxHostFor(sandboxId), token);
      else await writeGithubToken(modalHost(sandboxId), token);
    } catch (error) {
      if (error instanceof HostGoneError) return undefined;
      throw error;
    }
    tokenWrites.set(sandboxId, now);
    return "token";
  });
}

const SANDBOX_GONE = "This job's sandbox is gone, so there is no T3 to open.";

/**
 * A one-time pairing link to the T3 in a running job's sandbox, on the sandbox's encrypted tunnel.
 * A hibernated job is not woken for it. The link is returned for the intent's result only.
 */
export async function openT3(jobId: JobId): Promise<PairingResult> {
  const [job] = await api("jobs.find", { ids: [jobId] });
  if (!job) return { refused: `No job ${jobId}.` };
  if (isHibernated(job)) return { refused: HIBERNATED_MESSAGE };
  if (!job.sandbox_id) return { refused: "This job does not run in a cloud sandbox." };
  if (isBoxRef(job.sandbox_id)) return { refused: "This job runs in a Box, which has no T3 to open." };
  try {
    const tunnel = await tunnelUrl(job.sandbox_id, T3_PORT);
    switch (tunnel.kind) {
      case "url":
        return await pairT3(modalHost(job.sandbox_id), tunnel.url);
      case "no port":
        return { refused: "This sandbox started before T3 was reachable from outside it. It will be once it hibernates and wakes again." };
      case "not ready":
        return { refused: "The sandbox's T3 isn't reachable yet; try again in a moment." };
      default: {
        const never: never = tunnel;
        throw new Error(`unknown tunnel ${JSON.stringify(never)}`);
      }
    }
  } catch (error) {
    if (error instanceof HostGoneError) return { refused: SANDBOX_GONE };
    throw error;
  }
}

/** Sandboxes and slots the last reap found without an owner; a second sighting acts, so a launch in flight is never hit. */
const suspects = { sandboxes: new Set<string>(), slots: new Set<string>() };

/**
 * Cleans up after crashes. A running sandbox of this runner's label (and machine, when tagged)
 * that no job points at is terminated; its login cannot go back, since no job names its slot. A
 * slot held by a job of this machine with no pending launch and no running sandbox is freed.
 */
export async function reap() {
  const machine = await thisMachine();
  const listed = await modal.api.list(config.factory.sandbox.appName, { label: config.factory.label });
  const running = new Set(listed.map((s) => s.sandboxId));
  const ours = listed.filter((s) => !s.tags.machine || s.tags.machine === machine.id).map((s) => s.sandboxId);
  const owned = new Set(ours.length > 0 ? await api("sandboxes.owned", ours) : []);
  const orphans = ours.filter((id) => !owned.has(id));
  const terminated: string[] = [];
  for (const id of orphans.filter((id) => suspects.sandboxes.has(id))) {
    await terminateSandbox(id);
    terminated.push(id);
  }
  suspects.sandboxes = new Set(orphans.filter((id) => !terminated.includes(id)));

  const holders = await api("jobs.find", { held: "mine", set: ["codex_slot"], is: ["noPendingLaunch"] });
  const idle = holders.filter((h) => !h.sandbox_id || !running.has(h.sandbox_id));
  const freed: string[] = [];
  for (const holder of idle.filter((h) => suspects.slots.has(`${h.key}:${h.codex_slot}`))) {
    const cleared = await api("jobs.patch", {
      key: holder.key,
      expect: { codex_slot: holder.codex_slot, sandbox_id: holder.sandbox_id },
      is: ["noPendingLaunch"],
      set: { codex_slot: null },
    });
    if (cleared) freed.push(`${holder.key}:${holder.codex_slot}`);
  }
  suspects.slots = new Set(idle.map((h) => `${h.key}:${h.codex_slot}`).filter((id) => !freed.includes(id)));
  if (terminated.length > 0 || freed.length > 0) log("sandbox:reaped", { terminated, freed });
  return { terminated, freed, suspects: suspects.sandboxes.size + suspects.slots.size };
}

/**
 * Deletes the factory's Boxes no job holds, once they are older than the reap grace. A Box is not
 * tagged with a machine, so ownership is any job's sandbox_id on any machine, never this runner's alone.
 */
export async function reapBoxStrays(now = Date.now()) {
  const client = boxRuntime.api();
  const boxes = await client.list(BOX_LABEL);
  const owned = new Set(boxes.length > 0 ? (await api("sandboxes.owned", boxes.map((b) => boxRef(b.id)))).map(boxIdOf) : []);
  const reaped = await reapBoxes({ ...client, list: async () => boxes }, owned, now);
  if (reaped.deleted.length > 0 || reaped.failed.length > 0) log("box:reaped", reaped);
  return reaped;
}

/** Whether this machine has anything on Modal to look after, so a runner that never used it never calls Modal. */
async function usesModal() {
  const holding = await api("jobs.find", { held: "mine", is: ["holdsSandbox"] });
  return holding.length > 0 || resolveExecution(await api("settings.read")) === "modal";
}

let lastReap = 0;
let lastBoxReap = 0;

/** The timer's sandbox pass; each step on its own, so one failing does not skip the rest. */
export async function tickSandboxes(now = Date.now()) {
  const reapDue = now - lastReap >= REAP_EVERY_MS && (await usesModal());
  const reaped = reapDue ? await isolated(reap) : undefined;
  if (reaped && !("error" in reaped)) lastReap = now;
  const boxReapDue = now - lastBoxReap >= REAP_EVERY_MS && Boolean(boxRuntime.apiKey());
  const boxReaped = boxReapDue ? await isolated(() => reapBoxStrays(now)) : undefined;
  if (boxReaped && !("error" in boxReaped)) lastBoxReap = now;
  return {
    ...(boxReaped && { boxReaped }),
    settled: await isolated(settleInterrupted),
    tornDown: await isolated(teardownFinished),
    hibernated: await isolated(() => hibernateIdle(now)),
    tokens: await isolated(() => refreshTokens(now)),
    leases: await isolated(() => releaseOrphanLeases(now)),
    ...(reaped && { reaped }),
  };
}
