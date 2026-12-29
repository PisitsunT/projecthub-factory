import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, statfs } from "node:fs/promises";
import { cpus, freemem, loadavg, totalmem } from "node:os";
import { promisify } from "node:util";
import { loadConfig } from "../lib/config";
import { UNKNOWN, type Heartbeat, type Inventory } from "../lib/machine";
import { identify, type Machine } from "../lib/machine-id";
import { isLinux, isWindows } from "../lib/platform";
import { RUNNER_ROOT, runnerCommit } from "../lib/release";
import { sandboxReadiness } from "../lib/sandbox";
import { connectStatus, readHarnesses, readProjects, readT3Runtime } from "../lib/t3-state";
import { api } from "./api";
import { baseImageBuild } from "./base-image";
import { config } from "./config";
import { message, withTimeout } from "./queue";

const run = promisify(execFile);
const text = async (cmd: string, args: string[], cwd?: string) =>
  (await run(cmd, args, { cwd, timeout: 5_000, maxBuffer: 1024 * 1024 })).stdout;

let machine: Promise<Machine> | undefined;
export const thisMachine = () => (machine ??= identify(loadConfig().factory.machineId));

/** macOS keeps "free" low on purpose, so memory in use excludes the pages the kernel can hand back at once. */
export function parseVmStat(output: string, totalBytes: number) {
  const pageSize = Number(/page size of (\d+) bytes/.exec(output)?.[1]);
  if (!(pageSize > 0)) throw new Error("vm_stat has no page size");
  const pages = (name: string) => {
    const value = /^Pages (\w+):\s+(\d+)\.$/gm;
    for (const match of output.matchAll(value)) if (match[1] === name) return Number(match[2]);
    throw new Error(`vm_stat has no "Pages ${name}" line`);
  };
  const reclaimable = pages("free") + pages("inactive") + pages("speculative") + pages("purgeable");
  const usedBytes = totalBytes - reclaimable * pageSize;
  if (usedBytes < 0) throw new Error("vm_stat reports more reclaimable memory than the machine has");
  return { usedBytes, totalBytes };
}

export function parseDf(output: string) {
  const [header, row] = output.trim().split("\n");
  if (!header?.startsWith("Filesystem") || !header.includes("1024-blocks") || !row) throw new Error("df output has no 1024-blocks table");
  const columns = row.trim().split(/\s+/);
  const totalKb = Number(columns[1]);
  const freeKb = Number(columns[3]);
  if (!Number.isFinite(totalKb) || !Number.isFinite(freeKb) || totalKb <= 0) throw new Error("df row has no block counts");
  return { freeBytes: freeKb * 1024, totalBytes: totalKb * 1024 };
}

export type HeartbeatCollectors = { [K in keyof Heartbeat]: () => Promise<Heartbeat[K]> };
export type InventoryCollectors = { [K in keyof Inventory]-?: () => Promise<Inventory[K]> };

const settle = <T>(collect: () => Promise<T>) => collect().catch((): typeof UNKNOWN => UNKNOWN);

const cpuTimes = () => {
  const all = cpus().map(({ times }) => ({ idle: times.idle, total: times.user + times.nice + times.sys + times.irq + times.idle }));
  return { idle: all.reduce((sum, c) => sum + c.idle, 0), total: all.reduce((sum, c) => sum + c.total, 0), cores: all.length };
};

/** Windows keeps no load average, so this is the cores in use since the last reading; the first has nothing to compare with. */
export function coresInUse(read = cpuTimes) {
  let last: ReturnType<typeof cpuTimes> | undefined;
  return async () => {
    const before = last;
    const now = (last = read());
    if (!before || now.total <= before.total) throw new Error("no earlier CPU reading to compare with");
    const busy = 1 - (now.idle - before.idle) / (now.total - before.total);
    return { load1: Math.round(Math.max(0, busy) * now.cores * 100) / 100, cores: now.cores };
  };
}

/** Linux counts its disk cache as used; "available" is what programs can still get. */
export function parseMeminfo(text: string) {
  const bytes = (name: string) => {
    const kb = new RegExp(`^${name}:\\s+(\\d+) kB$`, "m").exec(text)?.[1];
    if (!kb) throw new Error(`/proc/meminfo has no ${name} line`);
    return Number(kb) * 1024;
  };
  const totalBytes = bytes("MemTotal");
  return { usedBytes: totalBytes - bytes("MemAvailable"), totalBytes };
}

/** The disk the runner's code is on. */
async function runnerDisk() {
  const { bavail, blocks, bsize } = await statfs(RUNNER_ROOT);
  return { freeBytes: bavail * bsize, totalBytes: blocks * bsize };
}

export function systemCollectors(capacity: () => Promise<Heartbeat["capacity"]>): HeartbeatCollectors {
  if (isWindows) return { cpu: coresInUse(), memory: async () => ({ usedBytes: totalmem() - freemem(), totalBytes: totalmem() }), disk: runnerDisk, capacity };
  const cpu = async () => ({ load1: loadavg()[0]!, cores: cpus().length });
  if (isLinux) return { cpu, memory: async () => parseMeminfo(await readFile("/proc/meminfo", "utf8")), disk: runnerDisk, capacity };
  return {
    cpu,
    memory: async () => parseVmStat(await text("vm_stat", []), totalmem()),
    disk: async () => parseDf(await text("df", ["-k", "/System/Volumes/Data"])),
    capacity,
  };
}

export async function collectHeartbeat(collectors: HeartbeatCollectors): Promise<Heartbeat> {
  const [cpu, memory, disk, capacity] = await Promise.all([
    settle(collectors.cpu),
    settle(collectors.memory),
    settle(collectors.disk),
    settle(collectors.capacity),
  ]);
  return { cpu, memory, disk, capacity };
}

export function parseOrigin(url: string) {
  return /[:/]([^/:]+)\/([^/]+?)(?:\.git)?\/?$/.exec(url.trim())?.slice(1).join("/");
}

export function inventoryCollectors(): InventoryCollectors {
  // The runner's own copy, which gains the checkouts it makes while it runs.
  const { factory } = config;
  return {
    runnerSha: runnerCommit,
    t3: async () => readT3Runtime(),
    connect: connectStatus,
    projects: () => readProjects({ statePath: factory.t3StatePath, repos: factory.repos }),
    repos: async () =>
      Promise.all(
        factory.repos.map(async (path) => ({
          path,
          origin: await text("git", ["-C", path, "remote", "get-url", "origin"]).then((url) => parseOrigin(url) ?? UNKNOWN, () => UNKNOWN),
        })),
      ),
    harnesses: async () => readHarnesses(),
    sandbox: async () => {
      const imageBuild = baseImageBuild();
      return { ...sandboxReadiness(factory.sandbox), ...(imageBuild && { imageBuild }) };
    },
  };
}

export async function collectInventory(collectors: InventoryCollectors): Promise<Inventory> {
  const [runnerSha, t3, connect, projects, repos, harnesses, sandbox] = await Promise.all([
    settle(collectors.runnerSha),
    settle(collectors.t3),
    settle(collectors.connect),
    collectors.projects().catch((): Inventory["projects"] => ({ source: UNKNOWN })),
    collectors.repos().catch((): Inventory["repos"] => []),
    settle(collectors.harnesses),
    settle(collectors.sandbox),
  ]);
  return { runnerSha, t3, connect, projects, repos, harnesses, sandbox };
}

/** Whether the Machines page wants this runner uninstalled; an older panel answers nothing. */
export const writeHeartbeat = async (machine: Machine, heartbeat: Heartbeat, now: Date): Promise<boolean> => {
  const answer: { uninstall?: boolean } | null | undefined = await api("machine.heartbeat", { name: machine.name, heartbeat, at: now }, machine.id);
  return answer?.uninstall === true;
};

export const writeInventory = (machineId: string, inventory: Inventory, now: Date) => api("machine.inventory", { inventory, at: now }, machineId);

const hashOf = (inventory: Inventory) => createHash("sha256").update(JSON.stringify(inventory)).digest("hex");

export function inventoryReporter(write: (inventory: Inventory) => Promise<boolean>) {
  let written: string | undefined;
  return async (inventory: Inventory): Promise<"written" | "unchanged" | "missing"> => {
    const hash = hashOf(inventory);
    if (hash === written) return "unchanged";
    if (!(await write(inventory))) return "missing";
    written = hash;
    return "written";
  };
}

type Log = (event: string, detail?: Record<string, unknown>) => void;

export function createBeat({
  machine,
  heartbeatCollectors,
  inventoryCollectors: inventory,
  inventoryMs,
  timeoutMs = 60_000,
  uninstall = () => {},
  log,
  now = Date.now,
}: {
  machine: Machine;
  heartbeatCollectors: HeartbeatCollectors;
  inventoryCollectors: InventoryCollectors;
  inventoryMs: number;
  /** A stalled collector or pool must not hold `running` forever and skip every later beat. */
  timeoutMs?: number;
  /** Called at each heartbeat while the Machines page wants this runner uninstalled. */
  uninstall?: () => void;
  log: Log;
  now?: () => number;
}) {
  const report = inventoryReporter((value) => writeInventory(machine.id, value, new Date(now())));
  let running = false;
  let inventoryAt: number | undefined;
  /** Bumped by each fresh request, so an inventory collected before it does not count as fresh. */
  let freshAsked = 0;
  async function beatOnce(withInventory: boolean) {
    const started = now();
    const heartbeat = await collectHeartbeat(heartbeatCollectors);
    if (await writeHeartbeat(machine, heartbeat, new Date(now()))) uninstall();
    log("heartbeat", { ms: now() - started, unknown: Object.entries(heartbeat).filter(([, v]) => v === UNKNOWN).map(([k]) => k) });
    if (!withInventory || (inventoryAt !== undefined && now() - inventoryAt < inventoryMs)) return;
    const collectedAt = now();
    const asked = freshAsked;
    const result = await report(await collectInventory(inventory));
    if (result !== "missing" && asked === freshAsked) inventoryAt = collectedAt;
    log("inventory", { ms: now() - collectedAt, result });
  }

  /**
   * `inventory: false` writes only the heartbeat, for the startup beat that runs before the reconcile;
   * `fresh` collects the inventory now, for a change the panel should not wait inventoryMinutes for.
   */
  return async function beat({ inventory: withInventory = true, fresh = false } = {}) {
    if (fresh) {
      freshAsked++;
      inventoryAt = undefined;
    }
    if (running) {
      log("heartbeat:skipped", { reason: "the previous beat is still running" });
      return;
    }
    running = true;
    try {
      await withTimeout(() => beatOnce(withInventory), timeoutMs, (error) => log("heartbeat:late-error", { error: message(error) }));
    } catch (error) {
      log("heartbeat:error", { error: message(error) });
    } finally {
      running = false;
    }
  };
}
