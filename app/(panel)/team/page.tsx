import { notFound } from "next/navigation";
import { connection } from "next/server";
import { Suspense } from "react";
import { FormSkeleton, PageSkeleton } from "@/components/panel/skeletons";
import { Team } from "@/components/panel/team";
import { db } from "@/db/client";
import { ownerEmails } from "@/lib/auth/owner";
import { assertAccess } from "@/lib/auth/server";
import { readMembers } from "@/lib/members";

async function Panel() {
  await connection();
  if ((await assertAccess()).role !== "owner") notFound();
  const owners = ownerEmails();
  // An owner's row from before they were one says nothing any more.
  const members = (await readMembers(db)).filter((m) => !owners.includes(m.email));
  return <Team owners={owners} members={members.map((m) => ({ email: m.email, role: m.role, canMerge: m.can_merge }))} />;
}

export default function TeamPage() {
  return (
    <Suspense fallback={<PageSkeleton title="Team"><FormSkeleton /></PageSkeleton>}>
      <Panel />
    </Suspense>
  );
}
