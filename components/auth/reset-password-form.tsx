"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { useState } from "react";
import { useForm } from "react-hook-form";
import { z } from "zod";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { authClient } from "@/lib/auth/client";
import { attempt } from "./attempt";
import { AuthCard, CODE_LIFE, emailCode, newPassword, PasswordField, TextField } from "./parts";

const requestCode = (email: string) => attempt(() => authClient.emailOtp.requestPasswordReset({ email }), "Could not send a code");

const askSchema = z.object({ email: z.email("Enter a valid email address") });

/** Sets a new password with a code mailed to the account's address, then signs in with it. */
export function ResetPasswordForm({ email, to, onBack }: { email: string; to: string; onBack: (changed: boolean) => void }) {
  const [sentTo, setSentTo] = useState<string | null>(null);
  const form = useForm({ resolver: zodResolver(askSchema), defaultValues: { email } });

  if (sentTo) return <NewPasswordForm email={sentTo} to={to} onBack={onBack} />;

  const onSubmit = form.handleSubmit(async (values) => {
    const failed = await requestCode(values.email);
    if (failed) form.setError("root", { message: failed.message });
    else setSentTo(values.email);
  });

  return (
    <AuthCard title="Forgot password" description="We email you a code to set a new one.">
      <form onSubmit={onSubmit} noValidate>
        <div className="flex flex-col gap-5">
          <TextField control={form.control} name="email" label="Email" type="email" autoComplete="email" />
          {form.formState.errors.root && <Failed title="Could not send a code">{form.formState.errors.root.message}</Failed>}
          <Button type="submit" disabled={form.formState.isSubmitting}>
            {form.formState.isSubmitting ? "Sending" : "Send code"}
          </Button>
          <Button type="button" variant="ghost" onClick={() => onBack(false)}>
            Back to sign in
          </Button>
        </div>
      </form>
    </AuthCard>
  );
}

const resetSchema = z.object({ otp: emailCode, password: newPassword });

function NewPasswordForm({ email, to, onBack }: { email: string; to: string; onBack: (changed: boolean) => void }) {
  const [resent, setResent] = useState(false);
  /** The password is set, but the other browsers were not signed out. */
  const [othersLeft, setOthersLeft] = useState(false);
  const form = useForm({ resolver: zodResolver(resetSchema), defaultValues: { otp: "", password: "" } });

  const onSubmit = form.handleSubmit(async ({ otp, password }) => {
    setResent(false);
    const failed = await attempt(() => authClient.emailOtp.resetPassword({ email, otp, password }), "Could not set the password");
    if (failed) {
      form.setError(/otp|code/i.test(failed.message) ? "otp" : "root", { message: /invalid otp/i.test(failed.message) ? "This code is wrong or no longer works." : failed.message });
      return;
    }
    if (await attempt(() => authClient.signIn.email({ email, password }), "Sign in failed")) {
      onBack(true);
      return;
    }
    // Neon Auth leaves them signed in unless it is set to end them, and one may be why the password is changed.
    if (await attempt(() => authClient.revokeOtherSessions(), "Could not sign out other browsers")) {
      setOthersLeft(true);
      return;
    }
    window.location.replace(to);
  });

  async function resend() {
    setResent(false);
    form.clearErrors("root");
    const failed = await requestCode(email);
    if (failed) form.setError("root", { message: failed.message });
    else setResent(true);
  }

  if (othersLeft) {
    return (
      <AuthCard title="Password changed" description="Browsers that were signed in before may still be. To sign them out, change the password once more from the menu with your email.">
        <Button className="w-full" onClick={() => window.location.replace(to)}>
          Continue
        </Button>
      </AuthCard>
    );
  }

  return (
    <AuthCard title="Set a new password" description={`If ${email} has an account, a code is on its way. ${CODE_LIFE}`}>
      <form onSubmit={onSubmit} noValidate>
        <div className="flex flex-col gap-5">
          <TextField control={form.control} name="otp" label="Code" inputMode="numeric" maxLength={6} autoComplete="one-time-code" hint={resent ? "A new code is on its way." : undefined} />
          <PasswordField control={form.control} name="password" label="New password" autoComplete="new-password" hint="At least 8 characters. Other browsers are signed out." />
          {form.formState.errors.root && <Failed title="That did not work">{form.formState.errors.root.message}</Failed>}
          <Button type="submit" disabled={form.formState.isSubmitting}>
            {form.formState.isSubmitting ? "Saving" : "Set password and sign in"}
          </Button>
          <div className="flex justify-between">
            <Button type="button" variant="ghost" size="sm" onClick={() => onBack(false)}>
              Back to sign in
            </Button>
            <Button type="button" variant="ghost" size="sm" onClick={resend}>
              Send a new code
            </Button>
          </div>
        </div>
      </form>
    </AuthCard>
  );
}

function Failed({ title, children }: { title: string; children: string | undefined }) {
  return (
    <Alert variant="error">
      <AlertTitle>{title}</AlertTitle>
      <AlertDescription>{children}</AlertDescription>
    </Alert>
  );
}
