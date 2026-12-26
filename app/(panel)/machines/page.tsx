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

async function Panel({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  await connection();
  const user = await assertUser();
  const [machines, projects, { machine }] = await Promise.all([load(machinesQuery(await assertMachineScope())), projectNames(db, user), searchParams]);
  const keyed = await keyedMachines(db, machines.initialData.map((m) => m.id));
  // Vercel names the repo it deployed.
  const { VERCEL_GIT_REPO_OWNER: owner = "<you>", VERCEL_GIT_REPO_SLUG: slug = "projecthub-factory" } = process.env;
  const setup = { downloadUrl: `https://github.com/${owner}/${slug}/releases/latest/download`, panelUrl: panelUrl() };
  return <Machines machines={machines} keyed={keyed} me={user.email} projects={projects.filter((p) => p.runs)} setup={setup} selected={typeof machine === "string" ? machine : undefined} />;
}

export default function MachinesPage(props: PageProps<"/machines">) {
  return (
    <Suspense fallback={<PageSkeleton title="Machines"><RowsSkeleton /></PageSkeleton>}>
      <Panel searchParams={props.searchParams} />
    </Suspense>
  );
}
