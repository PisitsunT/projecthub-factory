import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { connection } from "next/server";
import { CredentialsForm } from "@/components/auth/credentials-form";
import { returnTo, taskOf } from "@/lib/auth/return-to";
import { auth } from "@/lib/auth/server";

export const metadata: Metadata = { title: "Sign in · ProjectHub Factory" };

export default async function SignInPage({ searchParams }: PageProps<"/auth/sign-in">) {
  await connection();
  const to = returnTo((await searchParams).to);
  if ((await auth.getSession()).data?.user) redirect(to as "/");
  return (
    <main className="flex min-h-screen items-center justify-center p-6">
      <CredentialsForm mode="sign-in" to={to} task={taskOf(to)} />
    </main>
  );
}
