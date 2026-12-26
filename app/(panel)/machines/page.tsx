import { connection } from "next/server";
import { Suspense } from "react";
import { Machines } from "@/components/panel/machines";
import { PageSkeleton, RowsSkeleton } from "@/components/panel/skeletons";
import { db } from "@/db/client";
import { assertMachineScope, assertUser } from "@/lib/auth/server";
import { load, machinesQuery } from "@/lib/live-queries";
import { keyedMachines } from "@/lib/machine-keys";
import { waitingMachine } from "@/lib/machine-requests";
import { panelUrl } from "@/lib/panel-url";
import { projectNames } from "@/lib/projects";

async function Panel({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  await connection();
  const user = await assertUser();
  const [machines, projects, { machine, connect }] = await Promise.all([load(machinesQuery(await assertMachineScope())), projectNames(db, user), searchParams]);
  const [keyed, waiting] = await Promise.all([
    keyedMachines(db, machines.initialData.map((m) => m.id)),
    typeof connect === "string" ? waitingMachine({ db, user: async () => user }, connect) : undefined,
  ]);
  return (
    <Machines
      machines={machines}
      keyed={keyed}
      me={user.email}
      projects={projects.filter((p) => p.runs)}
      panelUrl={panelUrl()}
      waiting={waiting}
      selected={typeof machine === "string" ? machine : undefined}
    />
  );
}

export default function MachinesPage(props: PageProps<"/machines">) {
  return (
    <Suspense fallback={<PageSkeleton title="Machines"><RowsSkeleton /></PageSkeleton>}>
      <Panel searchParams={props.searchParams} />
    </Suspense>
  );
}
