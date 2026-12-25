import { eq, inArray } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type * as schema from "../db/schema";
import { machineKeys, machines, type MachineRow } from "../db/schema";
import { can, canIn, type SessionUser } from "./auth/owner";
import { REFUSED } from "./auth/roles";
import { hashOf, isMachineKey, isReportToken, newMachineKey, reportToken } from "./machine-key";
import { claimMachine, shareMachine, type MachineDeps, type MachineOutcome } from "./machine-owner";

// One key per machine, issued on the Machines page and shown once. A new key replaces the old one,
// and revoking it deletes the row, so the next request with it is refused; other machines keep theirs.

type Db = NodePgDatabase<typeof schema>;
type Reader = Pick<Db, "select">;

/** The machine a key signs in; null for one that was never issued or is revoked. */
export async function machineOfKey(db: Reader, key: string): Promise<string | null> {
  if (!isMachineKey(key)) return null;
  const [row] = await db.select({ id: machineKeys.machine_id }).from(machineKeys).where(eq(machineKeys.key_hash, hashOf(key)));
  return row?.id ?? null;
}

/** The machine a report token belongs to. */
export async function machineOfReport(db: Reader, token: string): Promise<string | null> {
  if (!isReportToken(token)) return null;
  const [row] = await db.select({ id: machineKeys.machine_id }).from(machineKeys).where(eq(machineKeys.report_hash, hashOf(token)));
  return row?.id ?? null;
}

/** Which of these machines hold a key. */
export async function keyedMachines(db: Reader, ids: readonly string[]): Promise<string[]> {
  if (ids.length === 0) return [];
  return (await db.select({ id: machineKeys.machine_id }).from(machineKeys).where(inArray(machineKeys.machine_id, [...ids]))).map((r) => r.id);
}

/** Stores a new key for the machine in place of any it had, and returns it; only its hash is kept. */
export async function storeKey(db: Pick<Db, "insert">, machineId: string, by: string): Promise<string> {
  const key = newMachineKey();
  const values = { key_hash: hashOf(key), report_hash: hashOf(reportToken(key)), created_at: new Date(), created_by: by };
  await db.insert(machineKeys).values({ machine_id: machineId, ...values }).onConflictDoUpdate({ target: machineKeys.machine_id, set: values });
  return key;
}

/** Its person for their own, whoever runs the project for one shared with it, and an admin for the rest. */
export function managesKey(user: SessionUser | null | undefined, machine: Pick<MachineRow, "person" | "project">): boolean {
  if (machine.person) return can(user, "work") && machine.person === user!.email;
  return machine.project ? canIn(user, "manage", machine.project) : can(user, "admin");
}

export type KeyOutcome = MachineOutcome & { key?: string };

const NOT_YOURS = { ok: false, message: "This machine's key isn't yours to change." } as const;

const managed = async (deps: MachineDeps, id: string) => {
  const user = await deps.user();
  const [machine] = await deps.db.select().from(machines).where(eq(machines.id, id));
  return machine && managesKey(user, machine) ? { machine, by: user!.email } : null;
};

export async function issueKey(deps: MachineDeps, id: string): Promise<KeyOutcome> {
  const found = await managed(deps, id);
  if (!found) return NOT_YOURS;
  return { ok: true, message: `${found.machine.name} has a new key. Any earlier one stopped working.`, key: await storeKey(deps.db, id, found.by) };
}

export async function revokeKey(deps: MachineDeps, id: string): Promise<KeyOutcome> {
  const found = await managed(deps, id);
  if (!found) return NOT_YOURS;
  await deps.db.delete(machineKeys).where(eq(machineKeys.machine_id, id));
  return { ok: true, message: `${found.machine.name}'s key is revoked. Its runner can't reach the factory until it gets a new one.` };
}

/** Makes a row for a machine that never reported in, so it can be someone's and hold a key before its runner starts. */
export const expectMachine = (db: Pick<Db, "insert">, id: string, name = `Machine ${id.slice(0, 8)}`) =>
  db.insert(machines).values({ id, name, last_seen_at: new Date(0), heartbeat: {} }).onConflictDoNothing();

/**
 * Adds a machine by the ID its installer prints: theirs, or everyone's when an admin says so, with
 * its key. One that is already someone else's is refused.
 */
export async function addMachine(deps: MachineDeps, input: string, shared: boolean): Promise<KeyOutcome> {
  const user = await deps.user();
  if (!can(user, shared ? "admin" : "work")) return { ok: false, message: shared ? "Only an admin can share a machine with everyone." : REFUSED.work };
  const id = input.trim();
  if (!/^[\w:.-]{4,200}$/.test(id)) return { ok: false, message: "This isn't a machine ID. Copy it as connect-machine.ts prints it." };
  await expectMachine(deps.db, id);
  const [machine] = await deps.db.select().from(machines).where(eq(machines.id, id));
  if (!(shared ? machine!.shared : machine!.person === user!.email)) {
    const outcome = await (shared ? shareMachine(deps, id, true) : claimMachine(deps, id));
    if (!outcome.ok) return { ok: false, message: "This machine is already set up for someone else. Ask an admin, or check the ID." };
  }
  return issueKey(deps, id);
}
