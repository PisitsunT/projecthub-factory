import { db } from "@/db/client";
import { machines } from "@/db/schema";
import type { SessionUser } from "@/lib/auth/owner";
import { panelUser } from "@/lib/auth/server";
import { reportedHarnesses } from "@/lib/machine";
import { peopleFor } from "@/lib/members";
import { inProject } from "@/lib/people";
import { readPrefs } from "@/lib/person-settings";
import { personalRegistry } from "@/lib/personal-registry";
import { registryFor } from "@/lib/projects";
import { readRegistry } from "@/lib/repositories";
import type { Asker, NewJobDeps } from "@/lib/new-job";
import { machineScopeOf, scopedMachines } from "@/lib/scope";
import { panelSource } from "@/lib/sources";

/** The harnesses on the machines this person sees. */
export async function harnessesFor(user: Asker) {
  const scope = machineScopeOf(user);
  return scope ? reportedHarnesses(await db.select().from(machines).where(scopedMachines(scope, machines)), Date.now()) : null;
}

/** The repositories `user` works in, as their forms offer them. */
const worksIn = async (user: SessionUser) => personalRegistry(registryFor(user, await readRegistry(db), "work"), await readPrefs(db, user.email));

/** The same, with only what the browser needs. */
export async function panelRepos(user: SessionUser) {
  return (await worksIn(user)).map(({ repo, display_name, enabled, is_default, hidden, project_id }) => ({ repo, display_name, enabled, is_default, hidden, project_id }));
}

/** How the panel files a job: in its source (lib/sources), as whoever is signed in, with the harnesses their machines report and the registered repos. */
export const newJobDeps: NewJobDeps = {
  user: panelUser,
  file: (draft, by) => panelSource().file!(draft, by),
  harnesses: harnessesFor,
  registry: async (user) => (user ? worksIn(user) : []),
  people: async (user, project) => inProject(await peopleFor(db, user), project),
};
