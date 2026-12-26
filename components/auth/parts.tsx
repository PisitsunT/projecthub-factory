"use client";

import type { ReactNode } from "react";
import { useState } from "react";
import { Controller, type Control, type FieldPath, type FieldValues } from "react-hook-form";
import { z } from "zod";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Field, FieldDescription, FieldError, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";

// What the pages for signing in and the user menu's password form share.

/** Neon Auth's own limits. */
export const newPassword = z.string().min(8, "Use at least 8 characters").max(128, "Use at most 128 characters");

export const emailCode = z.string().trim().regex(/^\d{6}$/, "Enter the 6-digit code from the email");

/** How long a mailed code works. */
export const CODE_LIFE = "It works for 5 minutes.";

export function Logo({ className }: { className?: string }) {
  return (
    <span aria-hidden className={cn("flex size-5 shrink-0 items-center justify-center rounded-[5px] bg-primary text-[11px] font-semibold text-primary-foreground", className)}>
      P
    </span>
  );
}

export function AuthCard({ title, description, children }: { title: string; description: ReactNode; children: ReactNode }) {
  return (
    <Card className="w-full max-w-sm">
      <CardHeader>
        <Logo className="mb-2 size-7 rounded-md text-sm" />
        <CardTitle render={<h1 />}>{title}</CardTitle>
        <CardDescription className="wrap-anywhere">{description}</CardDescription>
      </CardHeader>
      <CardContent>{children}</CardContent>
    </Card>
  );
}

type FormFieldProps<T extends FieldValues> = { control: Control<T>; name: FieldPath<T>; label: string; autoComplete: string; hint?: string };

export function TextField<T extends FieldValues>({ control, name, label, hint, ...input }: FormFieldProps<T> & { type?: "email"; inputMode?: "numeric"; maxLength?: number }) {
  return (
    <Controller
      name={name}
      control={control}
      render={({ field, fieldState }) => (
        <Field invalid={fieldState.invalid}>
          <FieldLabel htmlFor={name}>{label}</FieldLabel>
          <Input {...field} {...input} id={name} aria-invalid={fieldState.invalid} />
          {hint && <FieldDescription>{hint}</FieldDescription>}
          {fieldState.error && <FieldError match>{fieldState.error.message}</FieldError>}
        </Field>
      )}
    />
  );
}

/** A password, with a button that shows what was typed. */
export function PasswordField<T extends FieldValues>({ control, name, label, hint, autoComplete }: FormFieldProps<T>) {
  const [shown, setShown] = useState(false);
  return (
    <Controller
      name={name}
      control={control}
      render={({ field, fieldState }) => (
        <Field invalid={fieldState.invalid}>
          <FieldLabel htmlFor={name}>{label}</FieldLabel>
          <div className="relative w-full">
            <Input {...field} id={name} type={shown ? "text" : "password"} autoComplete={autoComplete} aria-invalid={fieldState.invalid} className="pe-14" />
            <button
              type="button"
              aria-label={`Show ${label.toLowerCase()}`}
              aria-pressed={shown}
              onClick={() => setShown((s) => !s)}
              className="absolute inset-y-1 end-1 rounded-md px-2 text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
            >
              {shown ? "Hide" : "Show"}
            </button>
          </div>
          {hint && <FieldDescription>{hint}</FieldDescription>}
          {fieldState.error && <FieldError match>{fieldState.error.message}</FieldError>}
        </Field>
      )}
    />
  );
}
