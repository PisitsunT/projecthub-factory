import { and, eq, isNull, ne, notInArray, or, sql, type SQL } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type * as schema from "../db/schema";
import { jobs, machines, tasks } from "../db/schema";
import { can, type SessionUser } from "./auth/owner";
import { REFUSED } from "./auth/roles";

// Whose machine is whose. A machine is someone's, shared, or new. Someone's runs their jobs and the
// ones nobody has, and their jobs run on it; a shared one runs those of everyone without a machine;
// a new one runs only what is pinned to it until it is set up as either. While no machine is set up,
// as in a factory of one person, every machine runs every job.

type Db = NodePgDatabase<typeof schema>;
type Reader = Pick<Db, "select">;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/** Whether a machine may run a job of `person` that is pinned to `target`; both may be null. */
export const mayRun = (machineId: string, person: SQL, target: SQL): SQL =>
  sql`coalesce((${target} is null or ${target} = ${machineId}) and (
    not exists (select 1 from machines m where m.person is not null or m.shared)
    or (${target} = ${machineId} and not exists (select 1 from machines m where m.id = ${machineId} and m.person is not null))
    or exists (
      select 1 from machines m where m.id = ${machineId} and (
        (m.person is not null and (${person} is null or m.person = ${person}))
        or (m.shared and (${person} is null or not exists (select 1 from machines o where o.person = ${person})))
      )
    )
  ), false)`;

const readKnown = (db: Reader) =>
  db.select({ id: machines.id, person: machines.person, shared: machines.shared, seen: machines.last_seen_at }).from(machines);

/** Machines are set up, but none is `person`'s or shared, so nothing would ever run their work. */
export async function lacksMachine(db: Reader, person: string): Promise<boolean> {
  const known = await readKnown(db);
  return known.some((m) => m.person !== null) && !known.some((m) => m.shared || m.person === person);
}

/** The machine whose runner should look at `person`'s work first: their own last seen, else a shared one; null when any will do. */
export async function machineFor(db: Reader, person: string | null): Promise<string | null> {
  if (!person) return null;
  const latestFirst = (await readKnown(db)).toSorted((a, b) => b.seen.getTime() - a.seen.getTime());
  return (latestFirst.find((m) => m.person === person) ?? latestFirst.find((m) => m.shared))?.id ?? null;
}

/** Throws when a task of `person` can't be pinned to the machine; someone else's reads the same as one that never reported in. */
export async function checkMachine(db: Reader, machineId: string | null | undefined, person: string | null) {
  if (!machineId) return;
  const [known] = await db.select({ person: machines.person }).from(machines).where(eq(machines.id, machineId));
  if (!known || (person && known.person && known.person !== person)) throw new Error(`no machine ${machineId} that can run this task has reported in`);
}

export type MachineDeps = { db: Db; user: () => Promise<SessionUser | null | undefined> };
export type MachineOutcome = { ok: true; message: string } | { ok: false; message: string };

const refuse = (message: string) => ({ ok: false, message }) as const;

/** The claim's lock, so no runner takes a job by the old rule while this changes it. */
const lockClaims = (tx: Tx) => tx.execute(sql`select pg_advisory_xact_lock(hashtext('projecthub-factory linear-poll'))`);

/** Takes the pin off waiting work of everyone but `keep`, or it could wait forever. */
async function unpin(tx: Tx, id: string, keep: string | null) {
  await tx
    .update(tasks)
    .set({ machine_id: null })
    .where(and(eq(tasks.machine_id, id), keep ? ne(tasks.assignee, keep) : undefined, notInArray(tasks.status, ["done", "canceled"])));
  await tx
    .update(jobs)
    .set({ target_machine_id: null })
    .where(and(eq(jobs.target_machine_id, id), keep ? ne(jobs.person, keep) : undefined, or(isNull(jobs.machine_id), eq(jobs.stage, "failed"))));
}

/**
 * Makes a new machine theirs. A member doesn't see new machines, so they give the id its installer
 * printed; one that is taken or shared answers as one that doesn't exist.
 */
export async function claimMachine(deps: MachineDeps, id: string): Promise<MachineOutcome> {
  const user = await deps.user();
  if (!can(user, "work")) return refuse(REFUSED.work);
  const person = user!.email;
  return deps.db.transaction(async (tx) => {
    await lockClaims(tx);
    const [mine] = await tx
      .update(machines)
      .set({ person })
      .where(and(eq(machines.id, id.trim()), isNull(machines.person), eq(machines.shared, false)))
      .returning({ id: machines.id, name: machines.name });
    if (!mine) return refuse("No new machine has this ID. Check the ID, and that its runner is running.");
    await unpin(tx, mine.id, person);
    return { ok: true, message: `${mine.name} is yours. It runs your jobs from now on.` };
  });
}

/** Its person gives it up; it is then new again, for an owner to share or anyone to claim. */
export async function releaseMachine(deps: MachineDeps, id: string): Promise<MachineOutcome> {
  const user = await deps.user();
  if (!can(user, "work")) return refuse(REFUSED.work);
  return deps.db.transaction(async (tx) => {
    await lockClaims(tx);
    const [gone] = await tx
      .update(machines)
      .set({ person: null })
      .where(and(eq(machines.id, id), eq(machines.person, user!.email)))
      .returning({ name: machines.name });
    if (!gone) return refuse("This machine isn't yours to release.");
    await unpin(tx, id, null);
    return { ok: true, message: `${gone.name} isn't yours any more.` };
  });
}

/** An owner makes a machine that belongs to nobody everyone's, or takes that back. */
export async function shareMachine(deps: MachineDeps, id: string, shared: boolean): Promise<MachineOutcome> {
  if (!can(await deps.user(), "admin")) return refuse("Only the factory owner can share a machine.");
  return deps.db.transaction(async (tx) => {
    await lockClaims(tx);
    const [machine] = await tx
      .update(machines)
      .set({ shared })
      .where(and(eq(machines.id, id), isNull(machines.person)))
      .returning({ name: machines.name });
    if (!machine) return refuse("Only a machine that belongs to nobody can be shared.");
    if (shared) return { ok: true, message: `${machine.name} is shared. It runs the jobs of everyone without a machine.` };
    await unpin(tx, id, null);
    return { ok: true, message: `${machine.name} isn't shared any more.` };
  });
}

/** Someone who can't work any more leaves no machine behind: theirs are new again. */
export async function releaseMachinesOf(tx: Tx, person: string) {
  await lockClaims(tx);
  const theirs = await tx.update(machines).set({ person: null }).where(eq(machines.person, person)).returning({ id: machines.id });
  for (const { id } of theirs) await unpin(tx, id, null);
}
