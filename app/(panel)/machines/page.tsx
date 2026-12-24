import { connection } from "next/server";
import { Suspense } from "react";
import { Machines } from "@/components/panel/machines";
import { PageSkeleton, RowsSkeleton } from "@/components/panel/skeletons";
import { assertMachineScope, assertUser } from "@/lib/auth/server";
import { load, machinesQuery } from "@/lib/live-queries";

async function Panel() {
  // Without a search param to make the page dynamic, Next would try to prerender it and log the cookie read as an error.
  await connection();
  const user = await assertUser();
  const machines = await load(machinesQuery(await assertMachineScope()));
  return <Machines machines={machines} me={user.email} />;
}

export default function MachinesPage() {
  return (
    <Suspense fallback={<PageSkeleton title="Machines"><RowsSkeleton rows={3} /></PageSkeleton>}>
      <Panel />
    </Suspense>
  );
}
