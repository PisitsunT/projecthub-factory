import { eq, inArray } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type * as schema from "../db/schema";
import { machineKeys, machines, type MachineRow } from "../db/schema";
import { can, canIn, type SessionUser } from "./auth/owner";
import { hashesOf, hashOf, isMachineKey, isReportToken, newMachineKey, type KeyHashes } from "./machine-key";
import type { MachineDeps, MachineOutcome } from "./machine-owner";

// One key per machine: made by the machine when it is connected (lib/machine-requests.ts), or
// issued on the Machines page and shown once. A new key replaces the old one,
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
  await storeHashes(db, machineId, hashesOf(key), by);
  return key;
}

/** Makes the key these are the hashes of the machine's only one. */
export async function storeHashes(db: Pick<Db, "insert">, machineId: string, { key_hash, report_hash }: KeyHashes, by: string) {
  const values = { key_hash, report_hash, created_at: new Date(), created_by: by };
  await db.insert(machineKeys).values({ machine_id: machineId, ...values }).onConflictDoUpdate({ target: machineKeys.machine_id, set: values });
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

