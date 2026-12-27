"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { ChevronsUpDownIcon, KeyRoundIcon, LogOutIcon, SlidersHorizontalIcon } from "lucide-react";
import { useTheme } from "next-themes";
import Link from "next/link";
import { useState } from "react";
import { useForm } from "react-hook-form";
import { z } from "zod";
import { attempt } from "@/components/auth/attempt";
import { newPassword, PasswordField } from "@/components/auth/parts";
import { AlertDialog, AlertDialogClose, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogPopup, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "@/components/ui/dialog";
import { Menu, MenuItem, MenuLinkItem, MenuPopup, MenuPrimitive, MenuRadioGroup, MenuSeparator, MenuTrigger } from "@/components/ui/menu";
import { Spinner } from "@/components/ui/spinner";
import { toastManager } from "@/components/ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "@/components/ui/tooltip";
import { authClient } from "@/lib/auth/client";
import { SIGN_IN } from "@/lib/auth/return-to";
import { ROLE_LABELS, type Access, type ProjectAccess } from "@/lib/auth/roles";
import { cn } from "@/lib/utils";
import { useAccess, useCan, useMe } from "./access";
import { dropAllDrafts } from "./drafts";
import { unsavedForms } from "./unsaved";

const THEMES = [
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
  { value: "system", label: "System" },
] as const;

/** Projects the menu lists before it only counts them, so Sign out stays in sight. */
const LISTED = 5;

const roleIn = ({ role, canMerge }: ProjectAccess) => (role === "member" && canMerge ? "Member · can merge" : ROLE_LABELS[role]);

/** What someone is, in the few words that fit under their email. */
function summary(access: Access | null): string {
  if (!access) return "";
  if (access.admin) return "Admin";
  const [only, ...more] = access.projects;
  if (!only) return "";
  return more.length === 0 ? `${ROLE_LABELS[only.role]} · ${only.name}` : `${access.projects.length} projects`;
}

/** Who is signed in, what they are, and what they set for themselves. */
export function UserMenu({ collapsed, onNavigate }: { collapsed: boolean; onNavigate?: () => void }) {
  const me = useMe();
  const access = useAccess();
  const mayWork = useCan("work");
  const { theme, setTheme } = useTheme();
  const [open, setOpen] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const [unsaved, setUnsaved] = useState<string[]>([]);
  const [asking, setAsking] = useState(false);
  const [changing, setChanging] = useState(false);
  const role = summary(access);

  async function signOut() {
    setLeaving(true);
    const failed = await attempt(() => authClient.signOut(), "Sign-out failed");
    if (!failed) {
      dropAllDrafts();
      // A full load ends the page's live connections and forgets what it showed.
      return window.location.replace(SIGN_IN);
    }
    setLeaving(false);
    toastManager.add({ type: "error", title: "Could not sign out", description: "You are still signed in. Check your connection and try again." });
  }

  function askOrSignOut() {
    const names = unsavedForms(me);
    if (names.length === 0) return void signOut();
    setUnsaved(names);
    setOpen(false);
    setAsking(true);
  }

  return (
    <>
      <Menu open={open} onOpenChange={setOpen}>
        <Tooltip disabled={!collapsed || open}>
          <TooltipTrigger
            render={
              <MenuTrigger
                aria-label={`Account: ${me}${role && `, ${role}`}`}
                className={cn(
                  "flex min-w-0 items-center gap-2 rounded-md text-left outline-none hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset data-popup-open:bg-accent",
                  collapsed ? "justify-center p-1" : "flex-1 px-1.5 py-1",
                )}
              />
            }
          >
            <span aria-hidden className="flex size-7 shrink-0 items-center justify-center rounded-full border bg-muted text-xs font-semibold uppercase">
              {me.slice(0, 1)}
            </span>
            {!collapsed && (
              <>
                <span className="min-w-0 flex-1 leading-tight">
                  <span className="block truncate text-[13px] font-medium">{me}</span>
                  <span className="block truncate text-xs text-muted-foreground">{role}</span>
                </span>
                <ChevronsUpDownIcon className="size-3.5 shrink-0 text-muted-foreground" />
              </>
            )}
          </TooltipTrigger>
          <TooltipPopup side="right" sideOffset={8}>
            {me}
            <br />
            <span className="text-muted-foreground">{role}</span>
          </TooltipPopup>
        </Tooltip>
        <MenuPopup align="start" side="top" className="w-64">
          <div className="px-2 pt-1.5 pb-1 text-sm">
            <p className="font-medium wrap-anywhere">{me}</p>
            {access?.admin ? (
              <p className="text-xs text-muted-foreground">Admin, in every project</p>
            ) : (
              <ul className="mt-1 flex flex-col gap-0.5 text-xs text-muted-foreground">
                {access?.projects.slice(0, LISTED).map((project) => (
                  <li key={project.id} className="flex justify-between gap-3">
                    <span className="min-w-0 truncate">{project.name}</span>
                    <span className="shrink-0">{roleIn(project)}</span>
                  </li>
                ))}
                {access && access.projects.length > LISTED && <li>and {access.projects.length - LISTED} more</li>}
              </ul>
            )}
          </div>
          <MenuSeparator />
          {mayWork && (
            <MenuLinkItem render={<Link href="/settings" onClick={onNavigate} />}>
              <SlidersHorizontalIcon />
              Your job settings
            </MenuLinkItem>
          )}
          <MenuItem onClick={() => setChanging(true)}>
            <KeyRoundIcon />
            Change password
          </MenuItem>
          <MenuRadioGroup value={theme} onValueChange={setTheme} aria-label="Theme" className="flex min-h-8 items-center justify-between gap-2 px-2 py-1 text-sm">
            <span aria-hidden>Theme</span>
            <span className="flex rounded-md border p-0.5">
              {THEMES.map(({ value, label }) => (
                <MenuPrimitive.RadioItem
                  key={value}
                  value={value}
                  className="cursor-default rounded-[5px] px-1.5 py-0.5 text-xs text-muted-foreground outline-none data-checked:bg-accent data-checked:text-foreground data-highlighted:text-foreground data-highlighted:ring-1 data-highlighted:ring-ring"
                >
                  {label}
                </MenuPrimitive.RadioItem>
              ))}
            </span>
          </MenuRadioGroup>
          <MenuSeparator />
          <MenuItem closeOnClick={false} disabled={leaving} onClick={askOrSignOut}>
            {leaving ? <Spinner /> : <LogOutIcon />}
            {leaving ? "Signing out…" : "Sign out"}
          </MenuItem>
        </MenuPopup>
      </Menu>
      <AlertDialog open={asking} onOpenChange={setAsking}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>Sign out?</AlertDialogTitle>
            <AlertDialogDescription>What you changed in {new Intl.ListFormat("en").format(unsaved)} is not saved and will be lost.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>Stay</AlertDialogClose>
            <Button disabled={leaving} onClick={signOut}>
              {leaving && <Spinner data-icon="inline-start" />}
              {leaving ? "Signing out…" : "Sign out"}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
      <Dialog open={changing} onOpenChange={setChanging}>
        <DialogPopup className="max-w-sm">
          <ChangePasswordForm email={me} onDone={() => setChanging(false)} />
        </DialogPopup>
      </Dialog>
    </>
  );
}

const passwordSchema = z.object({ current: z.string().min(1, "Enter your current password"), next: newPassword });

function ChangePasswordForm({ email, onDone }: { email: string; onDone: () => void }) {
  const form = useForm({ resolver: zodResolver(passwordSchema), defaultValues: { current: "", next: "" } });
  const { isSubmitting, errors } = form.formState;

  const onSubmit = form.handleSubmit(async ({ current, next }) => {
    const failed = await attempt(() => authClient.changePassword({ currentPassword: current, newPassword: next, revokeOtherSessions: true }), "Could not change the password");
    if (failed) {
      form.setError(failed.wrong ? "current" : "root", { message: failed.wrong ? "This is not your current password." : failed.message });
      return;
    }
    toastManager.add({ type: "success", title: "Password changed", description: "Other browsers are signed out within 5 minutes." });
    onDone();
  });

  return (
    <form onSubmit={onSubmit} noValidate className="flex min-h-0 flex-col">
      <DialogHeader>
        <DialogTitle>Change password</DialogTitle>
        <DialogDescription>Signs you out of other browsers. Your machines keep working.</DialogDescription>
      </DialogHeader>
      <DialogPanel className="flex flex-col gap-5">
        {/* Tells a password manager whose password this is. */}
        <input type="text" name="username" autoComplete="username" value={email} readOnly hidden />
        <PasswordField control={form.control} name="current" label="Current password" autoComplete="current-password" />
        <PasswordField control={form.control} name="next" label="New password" autoComplete="new-password" hint="At least 8 characters." />
        {errors.root && (
          <p role="alert" className="text-sm text-destructive">
            {errors.root.message}
          </p>
        )}
      </DialogPanel>
      <DialogFooter>
        <DialogClose render={<Button variant="outline" />}>Cancel</DialogClose>
        <Button type="submit" disabled={isSubmitting}>
          {isSubmitting && <Spinner data-icon="inline-start" />}
          Change password
        </Button>
      </DialogFooter>
    </form>
  );
}
