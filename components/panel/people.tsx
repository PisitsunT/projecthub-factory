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
import { toastManager } from "@/components/ui/toast";
import type { MemberOutcome } from "@/lib/members";

// What the Team and Projects pages share: a change that says how it went, and rows of people.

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

/** Asks before it removes or deletes. */
export function ConfirmButton({
  title,
  description,
  action,
  disabled,
  onConfirm,
  label,
}: {
  title: string;
  description: string;
  /** What the confirming button says. */
  action: string;
  disabled: boolean;
  onConfirm: () => void;
  /** Shows a button with this text; left out, an icon named by `title`. */
  label?: string;
}) {
  const [open, setOpen] = useState(false);
  return (
    <AlertDialog open={open} onOpenChange={setOpen}>
      <AlertDialogTrigger
        disabled={disabled}
        render={label ? <Button size="sm" variant="destructive-outline" /> : <Button size="icon-sm" variant="ghost" aria-label={title.replace(/\?$/, "")} />}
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
