import type { MachineRow } from "@/db/schema";

// Which machines someone picks from for a task: their own, the shared ones and those shared with the
// task's project, out of those they see. `checkPick` in lib/machine-owner.ts is the rule; this only
// keeps the forms from offering what it would refuse.

export type PickableMachine = Pick<MachineRow, "id" | "name" | "person" | "shared" | "project" | "last_seen_at">;
export type MachineChoices = {
  /** What picking none means for this task. */
  any: string;
  options: { id: string; name: string; whose: "Yours" | "Shared" | null; seen: Date }[];
};

/**
 * The same machines whoever has the task, since the viewer lends their own. `assignee` only says
 * where it goes without a pick; null is the viewer, whose it becomes when they file or start it.
 * `project` is the task's; null is a repository no project has.
 */
export function machineChoices(machines: readonly PickableMachine[], me: string, assignee: string | null, project: string | null): MachineChoices {
  const forMe = assignee === null || assignee === me;
  // While no machine is set up, every one runs every job.
  const solo = machines.every((m) => m.person === null && !m.shared && m.project === null);
  const option = (whose: "Yours" | "Shared" | null) => (m: PickableMachine) => ({ id: m.id, name: m.name, whose, seen: m.last_seen_at });
  const mine = machines.filter((m) => m.person === me).map(option("Yours"));
  const shared = machines.filter((m) => m.shared || (project !== null && m.project === project)).map(option("Shared"));
  const any = !forMe ? "Any machine they can use" : mine.length > 0 ? "Any of my machines" : shared.length > 0 ? "Any shared machine" : "Any machine";
  return { any, options: solo ? machines.map(option(null)) : [...mine, ...shared] };
}
