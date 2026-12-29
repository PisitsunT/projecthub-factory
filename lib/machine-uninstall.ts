import { eq } from "drizzle-orm";
import { machines } from "../db/schema";
import { isOnline } from "./machine";
import { managesKey } from "./machine-keys";
import type { MachineDeps, MachineOutcome } from "./machine-owner";

// Uninstalling a runner from the Machines page. The page records that it is asked, the runner reads
// that in the answer to its next heartbeat, removes its service, says so and stops
// (runner/uninstall.ts). The machine keeps its row, its key and its jobs, as after
// `factory-runner uninstall`.

/** Only an online machine can be asked: one that comes back later, perhaps installed anew, must not find an old order. */
export async function askUninstall(deps: MachineDeps, id: string, now = Date.now()): Promise<MachineOutcome> {
  const user = await deps.user();
  return deps.db.transaction(async (tx) => {
    const [machine] = await tx.select().from(machines).where(eq(machines.id, id)).for("update");
    if (!machine || !managesKey(user, machine)) return { ok: false, message: "This machine isn't yours to change." };
    if (!isOnline(machine.last_seen_at, now)) return { ok: false, message: `${machine.name} is offline. Run factory-runner uninstall on it instead.` };
    await tx.update(machines).set({ uninstall_asked_at: new Date(now) }).where(eq(machines.id, id));
    return { ok: true, message: `${machine.name} uninstalls its runner within a few minutes.` };
  });
}
