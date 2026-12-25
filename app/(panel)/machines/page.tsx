import { connection } from "next/server";
import { Suspense } from "react";
import { Machines } from "@/components/panel/machines";
import { PageSkeleton, RowsSkeleton } from "@/components/panel/skeletons";
import { db } from "@/db/client";
import { assertMachineScope, assertUser } from "@/lib/auth/server";
import { load, machinesQuery } from "@/lib/live-queries";
import { keyedMachines } from "@/lib/machine-keys";
import { panelUrl } from "@/lib/panel-url";
import { projectNames } from "@/lib/projects";

async function Panel() {
  // Without a search param to make the page dynamic, Next would try to prerender it and log the cookie read as an error.
  await connection();
  const user = await assertUser();
  const [machines, projects] = await Promise.all([load(machinesQuery(await assertMachineScope())), projectNames(db, user)]);
  const keyed = await keyedMachines(db, machines.initialData.map((m) => m.id));
  // Vercel names the repo it deployed.
  const { VERCEL_GIT_REPO_OWNER: owner = "<you>", VERCEL_GIT_REPO_SLUG: slug = "projecthub-factory" } = process.env;
  const setup = { downloadUrl: `https://github.com/${owner}/${slug}/releases/latest/download`, panelUrl: panelUrl() };
  return <Machines machines={machines} keyed={keyed} me={user.email} projects={projects.filter((p) => p.runs)} setup={setup} />;
}

export default function MachinesPage() {
  return (
    <Suspense fallback={<PageSkeleton title="Machines"><RowsSkeleton rows={3} /></PageSkeleton>}>
      <Panel />
    </Suspense>
  );
}
