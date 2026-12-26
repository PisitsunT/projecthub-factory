import { notFound } from "next/navigation";
import { connection } from "next/server";
import { Suspense } from "react";
import { PageSkeleton, RowsSkeleton } from "@/components/panel/skeletons";
import { Team } from "@/components/panel/team";
import { db } from "@/db/client";
import { can } from "@/lib/auth/owner";
import { assertUser } from "@/lib/auth/server";
import { projectNames } from "@/lib/projects";
import { readTeam } from "@/lib/team";

async function Panel({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  await connection();
  const user = await assertUser();
  if (!can(user, "admin")) notFound();
  const [people, projects, { person, add }] = await Promise.all([readTeam(db, user), projectNames(db, user), searchParams]);
  return <Team people={people} projects={projects} selected={typeof person === "string" ? person : undefined} adding={add !== undefined} />;
}

export default function TeamPage(props: PageProps<"/team">) {
  return (
    <Suspense fallback={<PageSkeleton title="Team"><RowsSkeleton /></PageSkeleton>}>
      <Panel searchParams={props.searchParams} />
    </Suspense>
  );
}
