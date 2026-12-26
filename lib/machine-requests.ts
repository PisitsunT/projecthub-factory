import { and, count, eq, gt, lte } from "drizzle-orm";
import { z } from "zod";
import { machineKeys, machineRequests, machines, type MachineRow } from "../db/schema";
import { can } from "./auth/owner";
import { REFUSED } from "./auth/roles";
import { connectCode, readCode } from "./machine-key";
import { managesKey, storeHashes } from "./machine-keys";
import { claimMachine, shareMachine, type MachineDeps, type MachineOutcome } from "./machine-owner";

// Connecting a machine without carrying a key to it. The machine makes its own key, sends only the
// key's hashes and shows a code that follows from them. Someone signed in opens the link it prints,
// compares the code and says the machine is theirs; that makes the key good. Until then the row is
// what anyone on the internet could have written, so the page says to compare the code, and nothing
// happens on opening the link.

/** How long a machine waits to be let in. */
export const REQUEST_TTL_MS = 10 * 60_000;
/** More machines than ever wait at once; past it, whoever is flooding the table waits too. */
const MOST_WAITING = 500;

export const SYSTEMS = ["Windows", "macOS", "Linux"] as const;
const sha256 = z.string().regex(/^[0-9a-f]{64}$/);

export const requestInput = z.strictObject({
  machine: z.string().regex(/^[\w:.-]{4,200}$/),
  // Shown to whoever lets it in, so no line breaks or characters that turn the text around.
  name: z.string().trim().min(1).max(100).regex(/^[^\p{C}\p{Zl}\p{Zp}]+$/u),
  system: z.enum(SYSTEMS),
  key_hash: sha256,
  report_hash: sha256,
});
export type MachineRequest = z.input<typeof requestInput>;

type Db = MachineDeps["db"];
type Asked = { ok: true; code: string } | { ok: false; status: number; message: string };

const alive = (now: number) => gt(machineRequests.created_at, new Date(now - REQUEST_TTL_MS));

/** Writes down that a machine asks to be connected. Anyone may send one. */
export async function askToConnect(db: Db, sent: unknown, now = Date.now()): Promise<Asked> {
  const parsed = requestInput.safeParse(sent);
  if (!parsed.success) return { ok: false, status: 400, message: z.prettifyError(parsed.error).slice(0, 500) };
  const { machine, ...rest } = parsed.data;
  await db.delete(machineRequests).where(lte(machineRequests.created_at, new Date(now - REQUEST_TTL_MS)));
  const [waiting] = await db.select({ n: count() }).from(machineRequests);
  if (waiting!.n >= MOST_WAITING) return { ok: false, status: 429, message: "Too many machines are waiting to be connected. Try again in ten minutes." };
  const code = connectCode(rest.key_hash);
  const added = await db
    .insert(machineRequests)
    .values({ code, machine_id: machine, ...rest, created_at: new Date(now) })
    .onConflictDoNothing()
    .returning({ code: machineRequests.code });
  return added.length > 0 ? { ok: true, code } : { ok: false, status: 409, message: "This code is taken. Run the command again for another." };
}

async function findWaiting(db: Db, typed: string, now: number) {
  const [row] = await db.select().from(machineRequests).where(and(eq(machineRequests.code, readCode(typed)), alive(now)));
  return row;
}

const isSetUp = (m: Pick<MachineRow, "person" | "shared" | "project">) => m.person !== null || m.shared || m.project !== null;

/** What the page shows of a waiting machine. `already`: its key is theirs to change, and it stays whose it is. */
export type WaitingMachine = { code: string; id: string; name: string; system: string; already: boolean; keyed: boolean };

/** The machine that shows this code, for whoever may add one; null when none waits with it. */
export async function waitingMachine(deps: MachineDeps, typed: string, now = Date.now()): Promise<WaitingMachine | null> {
  const user = await deps.user();
  if (!can(user, "work")) return null;
  const row = await findWaiting(deps.db, typed, now);
  if (!row) return null;
  const [known] = await deps.db
    .select({ person: machines.person, shared: machines.shared, project: machines.project, key: machineKeys.machine_id })
    .from(machines)
    .leftJoin(machineKeys, eq(machineKeys.machine_id, machines.id))
    .where(eq(machines.id, row.machine_id));
  const already = known !== undefined && isSetUp(known) && managesKey(user, known);
  return { code: row.code, id: row.machine_id, name: row.name, system: row.system, already, keyed: already && known.key !== null };
}

export type ConnectOutcome = MachineOutcome & { id?: string };

/** Lets the machine in: its key works from now on, and it is theirs, or everyone's when an admin says so. */
export async function connectMachine(deps: MachineDeps, typed: string, shared: boolean, now = Date.now()): Promise<ConnectOutcome> {
  const user = await deps.user();
  if (!can(user, "work")) return { ok: false, message: REFUSED.work };
  const row = await findWaiting(deps.db, typed, now);
  if (!row) return { ok: false, message: "No machine is waiting with this code. A code works once, for ten minutes; run the command on the machine again." };
  const id = row.machine_id;
  const [known] = await deps.db.select().from(machines).where(eq(machines.id, id));
  if (!(known && isSetUp(known) && managesKey(user, known))) {
    if (shared && !can(user, "admin")) return { ok: false, message: "Only an admin can share a machine with everyone." };
    // It never reported in, so it has no row yet.
    await deps.db.insert(machines).values({ id, name: row.name, last_seen_at: new Date(0), heartbeat: {} }).onConflictDoNothing();
    const taken = await (shared ? shareMachine(deps, id, true) : claimMachine(deps, id));
    if (!taken.ok) return { ok: false, message: "This machine is already set up for someone else. Ask an admin." };
  }
  return deps.db.transaction(async (tx) => {
    // Whoever takes the row lets it in, so a second press does nothing.
    const [mine] = await tx.delete(machineRequests).where(eq(machineRequests.code, row.code)).returning();
    if (!mine) return { ok: false, message: "This machine was connected a moment ago." };
    await storeHashes(tx, id, mine, user!.email);
    return { ok: true, id, message: `${mine.name} is connected. It goes on setting itself up.` };
  });
}
