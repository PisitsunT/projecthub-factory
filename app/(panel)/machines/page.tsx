import { connection } from "next/server";
import { Suspense } from "react";
import { Machines } from "@/components/panel/machines";
import { PageSkeleton, RowsSkeleton } from "@/components/panel/skeletons";
import { db } from "@/db/client";
import { assertMachineScope, assertUser } from "@/lib/auth/server";
import { load, machinesQuery } from "@/lib/live-queries";
import { projectNames } from "@/lib/projects";

async function Panel() {
  // Without a search param to make the page dynamic, Next would try to prerender it and log the cookie read as an error.
  await connection();
  const user = await assertUser();
  const [machines, projects] = await Promise.all([load(machinesQuery(await assertMachineScope())), projectNames(db, user)]);
  // Vercel names the repo it deployed.
  const { VERCEL_GIT_REPO_OWNER: owner = "<you>", VERCEL_GIT_REPO_SLUG: slug = "projecthub-factory" } = process.env;
  return <Machines machines={machines} me={user.email} projects={projects.filter((p) => p.runs)} repoUrl={`https://github.com/${owner}/${slug}.git`} />;
}

export default function MachinesPage() {
  return (
    <Suspense fallback={<PageSkeleton title="Machines"><RowsSkeleton rows={3} /></PageSkeleton>}>
      <Panel />
    </Suspense>
  );
}
