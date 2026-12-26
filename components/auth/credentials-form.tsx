"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { useState } from "react";
import { useForm } from "react-hook-form";
import { z } from "zod";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { authClient } from "@/lib/auth/client";
import { attempt } from "./attempt";
import { AuthCard, newPassword, PasswordField, TextField } from "./parts";
import { ResetPasswordForm } from "./reset-password-form";
import { VerifyEmailForm } from "./verify-email-form";

type Credentials = { email: string; password: string };

const MODES = {
  "sign-in": {
    title: "Sign in",
    description: "Sign in to ProjectHub Factory.",
    submit: "Sign in",
    pending: "Signing in",
    passwordAutoComplete: "current-password",
    password: z.string().min(1, "Enter your password"),
    call: (credentials: Credentials) => authClient.signIn.email(credentials),
  },
  "sign-up": {
    title: "Create an account",
    description: "Use the email that was added to a project. You confirm it with a code next.",
    submit: "Create account",
    pending: "Creating account",
    passwordAutoComplete: "new-password",
    password: newPassword,
    call: (credentials: Credentials) => authClient.signUp.email({ ...credentials, name: credentials.email }),
  },
} as const;

/** `to` is the page signing in leads to, already checked to be the panel's; `task` is the one it shows. */
export function CredentialsForm({ mode, to = "/", task }: { mode: keyof typeof MODES; to?: string; task?: string }) {
  const config = MODES[mode];
  const [verifying, setVerifying] = useState<string | null>(null);
  const [resetting, setResetting] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  /** The password was just reset but signing in with it wasn't done, so the older sessions are still to be ended. */
  const [endOthers, setEndOthers] = useState(false);
  const form = useForm<Credentials>({
    resolver: zodResolver(z.object({ email: z.email("Enter a valid email address"), password: config.password })),
    defaultValues: { email: "", password: "" },
  });

  async function onSubmit(credentials: Credentials) {
    setNotice(null);
    const failed = await attempt(() => config.call(credentials), `${config.submit} failed`);
    if (failed?.wrong) {
      form.setError("password", { message: "Email or password is wrong." });
      return;
    }
    if (failed && !failed.unverified) {
      form.setError("root", { message: failed.message });
      return;
    }
    // A new account, or a sign-in the server refused for an unconfirmed email, has just been sent a code.
    if (failed || mode === "sign-up") {
      setVerifying(credentials.email);
      return;
    }
    // Failing to must not keep the person out; changing the password again from the menu ends them too.
    if (endOthers) await attempt(() => authClient.revokeOtherSessions(), "Could not sign out other browsers");
    // A full load, so nothing the page held for whoever was here before stays.
    window.location.replace(to);
  }

  if (verifying) return <VerifyEmailForm email={verifying} to={to} />;
  if (resetting) {
    return (
      <ResetPasswordForm
        email={form.getValues("email")}
        to={to}
        onBack={(changed) => {
          form.resetField("password");
          setNotice(changed ? "Your password is changed. Sign in with it." : null);
          setEndOthers(changed);
          setResetting(false);
        }}
      />
    );
  }

  return (
    <AuthCard title={config.title} description={task ? `Sign in to open ${task}.` : config.description}>
      <form onSubmit={form.handleSubmit(onSubmit)} noValidate>
        <div className="flex flex-col gap-5">
          {notice && (
            <p role="status" className="text-sm">
              {notice}
            </p>
          )}
          <TextField control={form.control} name="email" label="Email" type="email" autoComplete="email" />
          <PasswordField control={form.control} name="password" label="Password" autoComplete={config.passwordAutoComplete} />
          {form.formState.errors.root && (
            <Alert variant="error">
              <AlertTitle>{config.submit} failed</AlertTitle>
              <AlertDescription>{form.formState.errors.root.message}</AlertDescription>
            </Alert>
          )}
          <Button type="submit" disabled={form.formState.isSubmitting}>
            {form.formState.isSubmitting ? config.pending : config.submit}
          </Button>
          {mode === "sign-in" && (
            <div className="flex flex-col items-center gap-2 text-center text-sm text-muted-foreground">
              <Button type="button" variant="link" size="sm" onClick={() => setResetting(true)}>
                Forgot password?
              </Button>
              <p>No account? Ask an admin to add you.</p>
            </div>
          )}
        </div>
      </form>
    </AuthCard>
  );
}
