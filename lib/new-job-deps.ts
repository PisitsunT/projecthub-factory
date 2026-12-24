import { db } from "@/db/client";
import { machines } from "@/db/schema";
import type { SessionUser } from "@/lib/auth/owner";
import { panelUser } from "@/lib/auth/server";
import { reportedHarnesses } from "@/lib/machine";
import { peopleFor } from "@/lib/members";
import { readPrefs } from "@/lib/person-settings";
import { personalRegistry } from "@/lib/personal-registry";
import { readRegistry } from "@/lib/repositories";
import type { Asker, NewJobDeps } from "@/lib/new-job";
import { machineScopeOf, scopedMachines } from "@/lib/scope";
import { panelSource } from "@/lib/sources";

/** The harnesses on the machines this person sees. */
export async function harnessesFor(user: Asker) {
  const scope = machineScopeOf(user);
  return scope ? reportedHarnesses(await db.select().from(machines).where(scopedMachines(scope, machines)), Date.now()) : null;
}

/** The repositories as `user`'s forms offer them, with only what the browser needs. */
export async function panelRepos(user: SessionUser) {
  const registry = personalRegistry(await readRegistry(db), await readPrefs(db, user.email));
  return registry.map(({ repo, display_name, enabled, is_default, hidden }) => ({ repo, display_name, enabled, is_default, hidden }));
}

/** How the panel files a job: in its source (lib/sources), as whoever is signed in, with the harnesses their machines report and the registered repos. */
export const newJobDeps: NewJobDeps = {
  user: panelUser,
  file: (draft, by) => panelSource().file!(draft, by),
  harnesses: harnessesFor,
  registry: async (user) => {
    const registry = await readRegistry(db);
    return user ? personalRegistry(registry, await readPrefs(db, user.email)) : registry;
  },
  people: (user) => peopleFor(db, user),
};
