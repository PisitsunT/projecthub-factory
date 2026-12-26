"use client";

import { Trash2Icon } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState, useTransition, type ReactNode } from "react";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Field, FieldLabel } from "@/components/ui/field";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { toastManager } from "@/components/ui/toast";
import { mayManage, PROJECT_ROLES, ROLE_LABELS, type ProjectRole } from "@/lib/auth/roles";
import type { MemberOutcome } from "@/lib/members";
import type { SettingsOutcome } from "@/lib/settings";
import { useAccess } from "./access";

// What the Team, Projects, Repositories and Machines pages share: a change that says how it went, and rows of people.

/** Runs one change at a time and says how it went. */
export function useTeamAction() {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const run = (send: () => Promise<MemberOutcome>, onDone?: () => void) =>
    startTransition(async () => {
      const outcome = await send().catch((e: unknown): MemberOutcome => ({ ok: false, message: e instanceof Error ? e.message : String(e) }));
      toastManager.add({ type: outcome.ok ? "success" : "error", title: outcome.message });
      // A refused change also reloads, so the row shows what is saved.
      router.refresh();
      if (outcome.ok) onDone?.();
    });
  return { pending, run };
}

/** For an action that only says why it was refused: what to say when it wasn't. */
export async function saying(message: string, sent: Promise<SettingsOutcome>): Promise<MemberOutcome> {
  const outcome = await sent;
  return outcome.ok ? { ok: true, message } : outcome;
}

/** Asks before it removes or deletes. */
export function ConfirmButton({
  title,
  description,
  action,
  disabled,
  onConfirm,
  label,
  variant = "destructive-outline",
}: {
  title: string;
  description: string;
  /** What the confirming button says. */
  action: string;
  disabled: boolean;
  onConfirm: () => void;
  /** Shows a button with this text; left out, an icon named by `title`. */
  label?: string;
  /** "outline" for a change that is easily undone. */
  variant?: "destructive-outline" | "outline";
}) {
  const [open, setOpen] = useState(false);
  return (
    <AlertDialog open={open} onOpenChange={setOpen}>
      <AlertDialogTrigger
        disabled={disabled}
        render={label ? <Button size="sm" variant={variant} /> : <Button size="icon-sm" variant="ghost" aria-label={title.replace(/\?$/, "")} />}
      >
        {label ?? <Trash2Icon />}
      </AlertDialogTrigger>
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription>{description}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogClose render={<Button variant="outline" />}>Cancel</AlertDialogClose>
          <Button
            variant="destructive"
            onClick={() => {
              setOpen(false);
              onConfirm();
            }}
          >
            {action}
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}

/** The roles the viewer may give in the project. */
export function RoleSelect({ label, project, role, disabled, onChange }: { label: string; project: string; role: ProjectRole; disabled: boolean; onChange: (role: ProjectRole) => void }) {
  const access = useAccess();
  const items = PROJECT_ROLES.filter((item) => mayManage(access, project, item)).map((item) => ({ value: item, label: ROLE_LABELS[item] }));
  return (
    <Select items={items} value={role} disabled={disabled} onValueChange={(next) => next && onChange(next)}>
      <SelectTrigger aria-label={label} className="w-32 min-w-0">
        <SelectValue />
      </SelectTrigger>
      <SelectPopup>
        {items.map((item) => (
          <SelectItem key={item.value} value={item.value}>
            {item.label}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}

/** For a member; an owner always may and a viewer never does. */
export function MergeSwitch({ canMerge, disabled, onChange }: { canMerge: boolean; disabled: boolean; onChange: (canMerge: boolean) => void }) {
  return (
    <Field className="w-auto flex-row items-center gap-2">
      <Switch checked={canMerge} disabled={disabled} onCheckedChange={onChange} />
      <FieldLabel className="font-normal">Can merge</FieldLabel>
    </Field>
  );
}

/** Someone the viewer can't change here. */
export function FixedLine({ email, role }: { email: string; role: ReactNode }) {
  return (
    <li className="flex items-center gap-4 p-3 text-sm">
      <span className="min-w-0 flex-1 truncate">{email}</span>
      <Badge variant="outline" className="rounded-md font-normal">
        {role}
      </Badge>
    </li>
  );
}

export const NO_INVITE = "Adding an email sends nothing. The person also needs an account with that email, and sign-up is off unless an admin turns it on; docs/operations.md has the steps.";
