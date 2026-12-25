import { and, eq, inArray, isNull, ne, notInArray, or, sql, type SQL } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type * as schema from "../db/schema";
import { jobs, machineKeys, machines, members,projectMembers, projects, tasks } from "../db/schema";
import { can, canIn, isAllowlisted, type SessionUser } from "./auth/owner";
import { REFUSED } from "./auth/roles";

// Whose machine is whose. A machine is someone's, shared with everyone or with one project, or new.
// Someone's runs their jobs, the ones nobody has and those they pin to it, in the projects they work
// in; a shared one runs those of everyone without a machine, one shared with a project only that
// project's; a new one runs only what is pinned to it until it is set up. While no machine is set
// up, as in a factory of one person, every machine runs every job.

type Db = NodePgDatabase<typeof schema>;
type Reader = Pick<Db, "select">;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/** Whether the person of machine `m` works in `project`. An admin does everywhere, which their machine says of itself. */
const worksIn = (m: SQL, project: SQL) =>
  sql`(${m}.any_project or exists (select 1 from project_members p where p.email = ${m}.person and p.project_id = ${project} and p.role <> 'viewer'))`;

/**
 * Whether a machine may run a job of `person` in `project` that is pinned to `target`; each may be
 * null. A pin holds whoever has the job, since only someone who may use the machine can set it
 * (`checkPick`), and `unpinStrays` takes it off when that ends.
 */
export const mayRun = (machineId: string, person: SQL, target: SQL, project: SQL): SQL =>
  sql`coalesce(${target} = ${machineId} or (${target} is null and (
    not exists (select 1 from machines m where m.person is not null or m.shared or m.project is not null)
    or exists (
      select 1 from machines m where m.id = ${machineId} and (
        (m.person is not null and (${person} is null or m.person = ${person}) and ${worksIn(sql`m`, project)})
        or ((m.shared or m.project = ${project}) and (${person} is null or not exists (select 1 from machines o where o.person = ${person} and ${worksIn(sql`o`, project)})))
      )
    )
  )), false)`;

const readKnown = (db: Reader) =>
  db.select({ id: machines.id, person: machines.person, shared: machines.shared, project: machines.project, seen: machines.last_seen_at }).from(machines);
type Known = Awaited<ReturnType<typeof readKnown>>[number];

const isSetUp = (m: Known) => m.person !== null || m.shared || m.project !== null;
/** Shared with everyone, or with the project the work is in. */
const sharedWith = (m: Known, project: string | null) => m.shared || (m.project !== null && m.project === project);

/** Machines are set up, but none is `person`'s or shared with them, so nothing would ever run their work in `project`. */
export async function lacksMachine(db: Reader, person: string, project: string | null): Promise<boolean> {
  const known = await readKnown(db);
  return known.some(isSetUp) && !known.some((m) => sharedWith(m, project) || m.person === person);
}

/** The machine whose runner should look at `person`'s work in `project` first: their own last seen, else a shared one; null when any will do. */
export async function machineFor(db: Reader, person: string | null, project: string | null): Promise<string | null> {
  if (!person) return null;
  const latestFirst = (await readKnown(db)).toSorted((a, b) => b.seen.getTime() - a.seen.getTime());
  return (latestFirst.find((m) => m.person === person) ?? latestFirst.find((m) => sharedWith(m, project)))?.id ?? null;
}

/**
 * The machine a task of `project` already names, or null when it is another project's, or someone's
 * who isn't in `whose`; left out, it may be anyone's. Throws when it never reported in.
 */
export async function checkMachine(db: Reader, machineId: string | null | undefined, project: string | null, whose?: readonly (string | null)[]): Promise<string | null> {
  if (!machineId) return null;
  const [known] = await db.select({ person: machines.person, project: machines.project }).from(machines).where(eq(machines.id, machineId));
  if (!known) throw cantRun(machineId);
  if (known.project && known.project !== project) return null;
  return whose && known.person && !whose.includes(known.person) ? null : machineId;
}

const cantRun = (machineId: string) => new Error(`no machine ${machineId} that can run this task has reported in`);

/**
 * The machine `picker` chose for a task of `project` that `assignee` has, or null for none. Throws
 * unless it is shared with them, or their own and the task is theirs, or no machine is set up yet.
 * Someone else's machine reads as one that never reported in, the assignee's too: only they pick it.
 */
export async function checkPick(db: Reader, machineId: string | null | undefined, picker: string, assignee: string | null, project: string | null): Promise<string | null> {
  if (!machineId) return null;
  if (!assignee) throw new Error("Give the task an assignee before picking its machine.");
  const known = await readKnown(db);
  const machine = known.find((m) => m.id === machineId);
  if (!machine || (machine.person && machine.person !== picker)) throw cantRun(machineId);
  if (machine.person && machine.person !== assignee) throw new Error("Your own machine runs only your own tasks. Pick a shared one, or leave the machine to its assignee.");
  if (machine.project && machine.project !== project) throw new Error("This machine is shared with another project, so it can't run this task.");
  if (!isSetUp(machine) && known.some(isSetUp)) {
    throw new Error("This machine isn't set up yet. Make it yours or share it on the Machines page first.");
  }
  return machineId;
}

export type MachineDeps = { db: Db; user: () => Promise<SessionUser | null | undefined> };
export type MachineOutcome = { ok: true; message: string } | { ok: false; message: string };

const refuse = (message: string) => ({ ok: false, message }) as const;

/**
 * The claim's lock, so no runner takes a job by the old rule while this changes it. Take it before
 * writing a repository, a project or a machine: the claim takes it first too, and then reads them.
 */
export const lockClaims = (tx: Tx) => tx.execute(sql`select pg_advisory_xact_lock(hashtext('projecthub-factory linear-poll'))`);

/** A job no runner is working on, whose pin still says where it goes. */
const waiting = or(isNull(jobs.machine_id), eq(jobs.stage, "failed"));
const openTask = notInArray(tasks.status, ["done", "canceled"]);

/** Takes the pin off waiting work of everyone but `keep`, or it could wait forever. */
async function unpin(tx: Tx, id: string, keep: string | null) {
  await tx
    .update(tasks)
    .set({ machine_id: null })
    .where(and(eq(tasks.machine_id, id), keep ? ne(tasks.assignee, keep) : undefined, openTask));
  await tx
    .update(jobs)
    .set({ target_machine_id: null })
    .where(and(eq(jobs.target_machine_id, id), keep ? ne(jobs.person, keep) : undefined, waiting));
}

/** Takes the pin off waiting work whose machine is another project's now, or of someone who no longer works in its project. */
export async function unpinStrays(tx: Tx) {
  await lockClaims(tx);
  const stray = (pin: SQL, project: SQL) =>
    sql`exists (select 1 from machines m where m.id = ${pin} and ((m.project is not null and m.project is distinct from ${project}) or (m.person is not null and not ${worksIn(sql`m`, project)})))`;
  await tx.update(tasks).set({ machine_id: null }).where(and(openTask, stray(sql`${tasks.machine_id}`, sql`${tasks.project}`)));
  await tx.update(jobs).set({ target_machine_id: null }).where(and(waiting, stray(sql`${jobs.target_machine_id}`, sql`${jobs.project}`)));
}

/**
 * Makes a new machine theirs. Only an admin sees new machines, so anyone else gives the id its
 * installer printed; one that is taken or shared answers as one that doesn't exist.
 */
export async function claimMachine(deps: MachineDeps, id: string): Promise<MachineOutcome> {
  const user = await deps.user();
  if (!can(user, "work")) return refuse(REFUSED.work);
  const person = user!.email;
  return deps.db.transaction(async (tx) => {
    await lockClaims(tx);
    const [mine] = await tx
      .update(machines)
      .set({ person, any_project: can(user, "admin") })
      .where(and(eq(machines.id, id.trim()), isNull(machines.person), isNull(machines.project), eq(machines.shared, false)))
      .returning({ id: machines.id, name: machines.name });
    if (!mine) return refuse("No new machine has this ID. Check the ID, and that its runner is running.");
    await unpin(tx, mine.id, person);
    return { ok: true, message: `${mine.name} is yours. It runs your jobs from now on.` };
  });
}

/** Its person gives it up; it is then new again, for an admin to share or anyone to claim. */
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

/** An admin makes a new machine everyone's, or takes that back. */
export async function shareMachine(deps: MachineDeps, id: string, shared: boolean): Promise<MachineOutcome> {
  if (!can(await deps.user(), "admin")) return refuse("Only an admin can share a machine with everyone.");
  return deps.db.transaction(async (tx) => {
    await lockClaims(tx);
    const [machine] = await tx
      .update(machines)
      .set({ shared })
      .where(and(eq(machines.id, id), isNull(machines.person), isNull(machines.project)))
      .returning({ name: machines.name });
    if (!machine) return refuse("Only a machine that belongs to nobody can be shared.");
    if (shared) return { ok: true, message: `${machine.name} is shared. It runs the jobs of everyone without a machine.` };
    await unpin(tx, id, null);
    return { ok: true, message: `${machine.name} isn't shared any more.` };
  });
}

/**
 * Whoever runs a project shares their own machine with it, or an admin a new one. Null takes that
 * back: the machine is then theirs again if they are who shared it, and otherwise new, so running a
 * project gives nobody a machine that wasn't theirs.
 */
export async function shareWithProject(deps: MachineDeps, id: string, project: string | null): Promise<MachineOutcome> {
  const user = await deps.user();
  const admin = can(user, "admin");
  if (project !== null && !canIn(user, "manage", project)) return refuse("Only an admin or an owner of the project can share a machine with it.");
  return deps.db.transaction(async (tx) => {
    await lockClaims(tx);
    const [machine] = await tx.select().from(machines).where(eq(machines.id, id.trim())).for("update");
    if (project === null) {
      if (!machine?.project || !canIn(user, "manage", machine.project)) return refuse("This machine isn't shared with a project of yours.");
      const back = machine.lent_by === user!.email ? machine.lent_by : null;
      await tx.update(machines).set({ project: null, lent_by: null, person: back, any_project: back === null || admin }).where(eq(machines.id, machine.id));
      await unpin(tx, machine.id, back);
      return { ok: true, message: back ? `${machine.name} is yours again.` : `${machine.name} isn't shared any more.` };
    }
    const fresh = machine && !isSetUp({ ...machine, seen: machine.last_seen_at });
    if (!machine || !(machine.person === user!.email || (admin && fresh))) return refuse("You can only share a machine of your own with a project.");
    const [found] = await tx.select({ name: projects.name }).from(projects).where(eq(projects.id, project)).for("share");
    if (!found) return refuse("This project is gone. Reload the page.");
    await tx.update(machines).set({ person: null, any_project: true, project, lent_by: machine.person }).where(eq(machines.id, machine.id));
    await unpinStrays(tx);
    return { ok: true, message: `${machine.name} is shared with ${found.name}. It runs the jobs there of everyone without a machine.` };
  });
}

/** What a project had to itself before it is deleted: its machines are new again. */
export async function releaseProjectMachines(tx: Tx, project: string) {
  await lockClaims(tx);
  const its = await tx.update(machines).set({ project: null, lent_by: null }).where(eq(machines.project, project)).returning({ id: machines.id });
  for (const { id } of its) await unpin(tx, id, null);
}

/** After someone lost a role: a machine of theirs runs only the projects they still work in, and with none left it is new again. */
export async function settleMachines(tx: Tx, person: string) {
  await lockClaims(tx);
  const [admin] = isAllowlisted(person) ? [true] : await tx.select({ email: members.email }).from(members).where(and(eq(members.email, person), eq(members.role, "admin")));
  if (admin) return;
  const [works] = await tx.select({ id: projectMembers.project_id }).from(projectMembers).where(and(eq(projectMembers.email, person), ne(projectMembers.role, "viewer"))).limit(1);
  const theirs = await tx.update(machines).set(works ? { any_project: false } : { person: null, any_project: true }).where(eq(machines.person, person)).returning({ id: machines.id });
  if (works) return unpinStrays(tx);
  for (const { id } of theirs) await unpin(tx, id, null);
  // A machine whose person left the factory signs in no more; whoever takes it over issues a new key.
  if (theirs.length > 0) await tx.delete(machineKeys).where(inArray(machineKeys.machine_id, theirs.map((m) => m.id)));
}
