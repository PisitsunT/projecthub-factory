import { notFound } from "next/navigation";
import { connection } from "next/server";
import { Suspense } from "react";
import { Projects } from "@/components/panel/projects";
import { PageSkeleton, RowsSkeleton } from "@/components/panel/skeletons";
import { db } from "@/db/client";
import { can } from "@/lib/auth/owner";
import { assertScope, assertUser } from "@/lib/auth/server";
import { readProjects, registryFor } from "@/lib/projects";
import { displayName } from "@/lib/repo-name";
import { readRegistry, readRepoStats } from "@/lib/repositories";

async function Panel({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  await connection();
  const user = await assertUser();
  if (!can(user, "lead")) notFound();
  const scope = await assertScope();
  const [projects, registry, stats, { project, loose }] = await Promise.all([readProjects(db, user), readRegistry(db), readRepoStats(db, scope), searchParams]);
  const repos = registryFor(user, registry, "manage").map((r) => ({ repo: r.repo, name: displayName(r), project: r.project_id, open: stats.find((s) => s.repo === r.repo)?.open ?? 0 }));
  return <Projects projects={projects} repos={repos} selected={typeof project === "string" ? project : undefined} looseOpen={loose !== undefined} />;
}

export default function ProjectsPage(props: PageProps<"/projects">) {
  return (
    <Suspense fallback={<PageSkeleton title="Projects"><RowsSkeleton /></PageSkeleton>}>
      <Panel searchParams={props.searchParams} />
    </Suspense>
  );
}
