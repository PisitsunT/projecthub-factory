import { notFound } from "next/navigation";
import { connection } from "next/server";
import { Suspense } from "react";
import { FormSkeleton, PageSkeleton } from "@/components/panel/skeletons";
import { Team } from "@/components/panel/team";
import { db } from "@/db/client";
import { adminEmails, can } from "@/lib/auth/owner";
import { assertUser } from "@/lib/auth/server";
import { readAdmins } from "@/lib/members";
import { readProjects } from "@/lib/projects";

async function Panel() {
  await connection();
  const user = await assertUser();
  if (!can(user, "admin")) notFound();
  const configured = adminEmails();
  const [added, projects] = await Promise.all([readAdmins(db), readProjects(db, user)]);
  return <Team configured={configured} added={added.map((m) => m.email).filter((email) => !configured.includes(email))} projects={projects} />;
}

export default function TeamPage() {
  return (
    <Suspense fallback={<PageSkeleton title="Team"><FormSkeleton /></PageSkeleton>}>
      <Panel />
    </Suspense>
  );
}
