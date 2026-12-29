import type { MachineRow } from "@/db/schema";
import { isOnline, isUninstalled, parseHeartbeat, parseInventory, uninstallAsked, UNKNOWN } from "@/lib/machine";

const DISK_LOW = 0.1;
/** An uninstall that didn't happen is news for a day, not for as long as the machine is kept. */
const STILL_SAID_MS = 86_400_000;

/** What keeps a machine from working, and what to do about it. `label` is the short form for its row. */
export type Problem = { label: string; title: string; fix: string };

/** Nothing was ever heard of a machine added by its ID until its runner starts. */
export const neverStarted = (machine: Pick<MachineRow, "last_seen_at">) => machine.last_seen_at.getTime() === 0;

/**
 * What is wrong with a machine at `now`, the worst first. What it last reported is old news while it
 * is offline, so then only that is said, and nothing is said of what its runner could not read.
 */
export function machineProblems(
  machine: Pick<MachineRow, "last_seen_at" | "heartbeat" | "inventory" | "uninstall_asked_at" | "uninstalled_at">,
  keyed: boolean,
  now: number,
): Problem[] {
  // Someone wanted that, so there is nothing to look at.
  if (isUninstalled(machine)) return [];
  const noKey = { label: "No key", title: "It has no key", fix: "Its runner can't take jobs until it is given a new key." };
  if (neverStarted(machine)) {
    const waiting = { label: "Not started", title: "Its runner has not started yet", fix: "Run the command of Add machine on it again." };
    return keyed ? [waiting] : [noKey, waiting];
  }
  const problems: Problem[] = keyed ? [] : [noKey];
  if (!isOnline(machine.last_seen_at, now)) {
    return [...problems, { label: "Offline", title: "It is offline", fix: "Turn it on. If it is on, restart its runner there: factory-runner restart." }];
  }
  const asked = machine.uninstall_asked_at;
  if (asked && !uninstallAsked(machine, now) && now - asked.getTime() < STILL_SAID_MS) {
    problems.push({ label: "Still installed", title: "Its runner did not uninstall itself", fix: "It may be an older release. Run factory-runner uninstall on it, or factory-runner update and ask again." });
  }
  const inventory = parseInventory(machine.inventory);
  if (inventory && inventory.t3 !== UNKNOWN && !inventory.t3.up) problems.push({ label: "T3 down", title: "T3 is down", fix: "It can't start jobs. Open T3 Code on it." });
  const missing = reposNotInT3(machine.inventory);
  if (missing.length > 0) {
    problems.push({
      label: "Not in T3",
      title: missing.length === 1 ? `${missing[0]} isn't in T3` : `${missing.length} repositories aren't in T3`,
      fix: "Add the folder as a project in T3 Code on it.",
    });
  }
  const disk = parseHeartbeat(machine.heartbeat)?.disk;
  if (disk && disk !== UNKNOWN && disk.freeBytes / disk.totalBytes < DISK_LOW) problems.push({ label: "Disk low", title: "Its disk is almost full", fix: "Clear some space on it." });
  return problems;
}

/** The factory's checkouts T3 has no project for; none when T3's projects could not be read. */
function reposNotInT3(value: unknown): string[] {
  const inventory = parseInventory(value);
  if (!inventory || inventory.projects.source === UNKNOWN) return [];
  const paths = new Set(inventory.projects.items.map((p) => p.path));
  return inventory.repos.filter((r) => !paths.has(r.path)).map((r) => (r.origin === UNKNOWN ? r.path : r.origin));
}
