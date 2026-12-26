import type { Metadata } from "next";
import { connection } from "next/server";
import { ForbiddenCard } from "@/components/auth/forbidden-card";
import { auth } from "@/lib/auth/server";

export const metadata: Metadata = { title: "Forbidden · ProjectHub Factory" };

export default async function ForbiddenPage() {
  // The SDK logs a prerender attempt's cookie read as an error, so opt out of prerendering first.
  await connection();
  const { data } = await auth.getSession();
  // An unverified address says nothing of whether it is on the team: only its inbox's owner may learn that.
  const reason = data?.user && !data.user.emailVerified ? "unverified" : "not-on-team";
  return (
    <main className="flex min-h-screen items-center justify-center p-6">
      <ForbiddenCard reason={reason} email={data?.user?.email} />
    </main>
  );
}
