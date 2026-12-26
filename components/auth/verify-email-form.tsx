"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { useState } from "react";
import { useForm } from "react-hook-form";
import { z } from "zod";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { authClient } from "@/lib/auth/client";
import { attempt } from "./attempt";
import { AuthCard, CODE_LIFE, emailCode, TextField } from "./parts";

const schema = z.object({ otp: emailCode });

type Code = z.infer<typeof schema>;

export function VerifyEmailForm({ email, to }: { email: string; to: string }) {
  const [resent, setResent] = useState(false);
  const form = useForm<Code>({ resolver: zodResolver(schema), defaultValues: { otp: "" } });

  async function onSubmit({ otp }: Code) {
    const failed = await attempt(() => authClient.emailOtp.verifyEmail({ email, otp }), "Verification failed");
    if (failed) {
      form.setError("otp", { message: failed.message });
      return;
    }
    window.location.replace(to);
  }

  async function resend() {
    setResent(false);
    form.clearErrors("root");
    const failed = await attempt(
      () => authClient.emailOtp.sendVerificationOtp({ email, type: "email-verification" }),
      "Could not send a new code",
    );
    if (failed) form.setError("root", { message: failed.message });
    else setResent(true);
  }

  return (
    <AuthCard title="Verify your email" description={`We sent a code to ${email}. ${CODE_LIFE}`}>
      <form onSubmit={form.handleSubmit(onSubmit)} noValidate>
        <div className="flex flex-col gap-5">
          <TextField control={form.control} name="otp" label="Verification code" inputMode="numeric" maxLength={6} autoComplete="one-time-code" hint={resent ? "A new code is on its way." : undefined} />
          {form.formState.errors.root && (
            <Alert variant="error">
              <AlertTitle>Could not send a new code</AlertTitle>
              <AlertDescription>{form.formState.errors.root.message}</AlertDescription>
            </Alert>
          )}
          <Button type="submit" disabled={form.formState.isSubmitting}>
            {form.formState.isSubmitting ? "Verifying" : "Verify"}
          </Button>
          <Button type="button" variant="ghost" onClick={resend}>
            Send a new code
          </Button>
        </div>
      </form>
    </AuthCard>
  );
}
