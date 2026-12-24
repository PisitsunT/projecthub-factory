import { notFound } from "next/navigation";
import { connection } from "next/server";
import { Suspense } from "react";
import { Repositories } from "@/components/panel/repositories";
import { PageSkeleton, RowsSkeleton } from "@/components/panel/skeletons";
import { db } from "@/db/client";
import { can } from "@/lib/auth/owner";
import { assertMachineScope, assertScope, assertUser } from "@/lib/auth/server";
import { load, machinesQuery } from "@/lib/live-queries";
import { modalEnvConfigured } from "@/lib/modal-secrets";
import { readPrefs } from "@/lib/person-settings";
import { REPO_NAME } from "@/lib/repo-name";
import { readRegistry, readRepoStats } from "@/lib/repositories";

async function Panel({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  await connection();
  const user = await assertUser();
  if (!can(user, "work")) notFound();
  const scope = await assertScope();
  const [machines, registry, stats, prefs, { repo }] = await Promise.all([
    load(machinesQuery(await assertMachineScope())),
    readRegistry(db),
    readRepoStats(db, scope),
    readPrefs(db, user.email),
    searchParams,
  ]);
  const selected = typeof repo === "string" && REPO_NAME.test(repo) ? repo : undefined;
  return <Repositories registry={registry} stats={stats} machines={machines} prefs={prefs} selected={selected} panelTakesSecrets={modalEnvConfigured()} />;
}

export default function RepositoriesPage(props: PageProps<"/repositories">) {
  return (
    <Suspense fallback={<PageSkeleton title="Repositories"><RowsSkeleton /></PageSkeleton>}>
      <Panel searchParams={props.searchParams} />
    </Suspense>
  );
}
