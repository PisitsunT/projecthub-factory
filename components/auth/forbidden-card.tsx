"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { authClient } from "@/lib/auth/client";
import { signInPath } from "@/lib/auth/return-to";
import { attempt } from "./attempt";
import { AuthCard } from "./parts";

const COPY = {
  "not-on-team": {
    title: "Not on the team yet",
    description: "Ask an admin, or an owner of your project, to add this email.",
    action: "Use another account",
  },
  unverified: {
    title: "Email not verified",
    description: "This account has not confirmed its email yet. Sign in again to get a code.",
    action: "Sign in again",
  },
} as const;

/** Shown in place of the page that was asked for, whose address the browser still has. */
export function ForbiddenCard({ reason, email }: { reason: keyof typeof COPY; email: string | undefined }) {
  const copy = COPY[reason];
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  async function switchAccount() {
    setPending(true);
    setFailure(null);
    const failed = await attempt(() => authClient.signOut(), "Sign-out failed");
    if (!failed) return window.location.replace(signInPath(window.location.pathname + window.location.search));
    setFailure(failed.message);
    setPending(false);
  }

  function checkAgain() {
    if (window.location.pathname.startsWith("/auth/")) window.location.replace("/");
    else window.location.reload();
  }

  return (
    <AuthCard title={copy.title} description={copy.description}>
      <div className="flex flex-col gap-3">
        {email && (
          <p className="rounded-lg border px-3 py-2 text-sm wrap-anywhere">
            <span className="text-muted-foreground">Signed in as </span>
            {email}
          </p>
        )}
        {reason === "not-on-team" && (
          <Button onClick={checkAgain} disabled={pending}>
            Check again
          </Button>
        )}
        <Button variant={reason === "not-on-team" ? "outline" : "default"} onClick={switchAccount} disabled={pending}>
          {copy.action}
        </Button>
        {failure && (
          <p role="alert" className="text-sm text-destructive">
            {failure}
          </p>
        )}
      </div>
    </AuthCard>
  );
}
