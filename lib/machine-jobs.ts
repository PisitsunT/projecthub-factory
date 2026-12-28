import { eq, sql, type SQL } from "drizzle-orm";
import { machines } from "../db/schema";
import { MAX_MACHINE_JOBS } from "./machine";
import { managesKey } from "./machine-keys";
import type { MachineDeps, MachineOutcome } from "./machine-owner";

// How many jobs a machine runs at once: what the Machines page says, else its config's maxInFlight.
// The panel applies it to every claim and launch, so a change holds at the runner's next one and a
// lower number never stops a job that runs.

/** The machine's limit, or `configured` while nobody set one on the page. */
export const jobLimit = (machineId: string, configured: number): SQL<number> =>
  sql<number>`coalesce((select m.max_jobs from machines m where m.id = ${machineId}), ${configured}::int)`;

/** Whoever manages the machine's key also says how many jobs it runs. */
export async function setMaxJobs(deps: MachineDeps, id: string, max: number): Promise<MachineOutcome> {
  if (!Number.isInteger(max) || max < 1 || max > MAX_MACHINE_JOBS) return { ok: false, message: `Pick a number from 1 to ${MAX_MACHINE_JOBS}.` };
  const user = await deps.user();
  return deps.db.transaction(async (tx) => {
    const [machine] = await tx.select().from(machines).where(eq(machines.id, id)).for("update");
    if (!machine || !managesKey(user, machine)) return { ok: false, message: "This machine isn't yours to change." };
    await tx.update(machines).set({ max_jobs: max }).where(eq(machines.id, id));
    return { ok: true, message: `${machine.name} runs up to ${max} ${max === 1 ? "job" : "jobs"} at once.` };
  });
}
