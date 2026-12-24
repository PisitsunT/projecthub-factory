import { notFound } from "next/navigation";
import { connection } from "next/server";
import { Suspense } from "react";
import { Projects } from "@/components/panel/projects";
import { FormSkeleton, PageSkeleton } from "@/components/panel/skeletons";
import { db } from "@/db/client";
import { can } from "@/lib/auth/owner";
import { assertUser } from "@/lib/auth/server";
import { readProjects, registryFor } from "@/lib/projects";
import { displayName } from "@/lib/repo-name";
import { readRegistry } from "@/lib/repositories";

async function Panel({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  await connection();
  const user = await assertUser();
  if (!can(user, "lead")) notFound();
  const [projects, registry, { project }] = await Promise.all([readProjects(db, user), readRegistry(db), searchParams]);
  const repos = registryFor(user, registry, "manage").map((r) => ({ repo: r.repo, name: displayName(r), project: r.project_id }));
  return <Projects projects={projects} repos={repos} selected={typeof project === "string" ? project : undefined} />;
}

export default function ProjectsPage(props: PageProps<"/projects">) {
  return (
    <Suspense fallback={<PageSkeleton title="Projects"><FormSkeleton /></PageSkeleton>}>
      <Panel searchParams={props.searchParams} />
    </Suspense>
  );
}
