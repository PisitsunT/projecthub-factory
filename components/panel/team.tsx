"use client";

import { Trash2Icon, UserPlusIcon } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { removeMember, saveMember } from "@/app/actions/team";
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
import { Input } from "@/components/ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { toastManager } from "@/components/ui/toast";
import { MEMBER_ROLES, ROLE_HINTS, ROLE_LABELS, type MemberRole } from "@/lib/auth/roles";
import type { MemberInput, MemberOutcome } from "@/lib/members";
import { PanelHeader } from "./panel-header";
import { SettingsSection } from "./settings-section";

const roleItems = MEMBER_ROLES.map((role) => ({ value: role, label: ROLE_LABELS[role] }));

function useTeamAction() {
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

function RoleSelect({ label, role, disabled, onChange }: { label: string; role: MemberRole; disabled: boolean; onChange: (role: MemberRole) => void }) {
  return (
    <Select items={roleItems} value={role} disabled={disabled} onValueChange={(next) => next && onChange(next)}>
      <SelectTrigger aria-label={label} className="w-32 min-w-0">
        <SelectValue />
      </SelectTrigger>
      <SelectPopup>
        {roleItems.map((item) => (
          <SelectItem key={item.value} value={item.value}>
            {item.label}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}

function MergeSwitch({ role, canMerge, disabled, onChange }: { role: MemberRole; canMerge: boolean; disabled: boolean; onChange: (canMerge: boolean) => void }) {
  return (
    <Field className="flex-row items-center gap-2">
      <Switch checked={role === "member" && canMerge} disabled={disabled || role !== "member"} onCheckedChange={onChange} />
      <FieldLabel className="font-normal">Can merge</FieldLabel>
    </Field>
  );
}

function RemoveButton({ email, disabled, onRemove }: { email: string; disabled: boolean; onRemove: () => void }) {
  const [open, setOpen] = useState(false);
  return (
    <AlertDialog open={open} onOpenChange={setOpen}>
      <AlertDialogTrigger disabled={disabled} render={<Button size="icon-sm" variant="ghost" aria-label={`Remove ${email}`} />}>
        <Trash2Icon />
      </AlertDialogTrigger>
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>Remove {email}?</AlertDialogTitle>
          <AlertDialogDescription>They can no longer open the panel. Tasks they filed or are assigned to stay as they are, and their machines no longer belong to anyone.</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogClose render={<Button variant="outline" />}>Cancel</AlertDialogClose>
          <Button
            variant="destructive"
            onClick={() => {
              setOpen(false);
              onRemove();
            }}
          >
            Remove
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}

function MemberLine({ member }: { member: MemberInput }) {
  const { pending, run } = useTeamAction();
  const save = (change: Partial<MemberInput>) => run(() => saveMember({ ...member, ...change }));
  return (
    <li className="flex flex-wrap items-center gap-x-4 gap-y-2 p-3">
      <span className="min-w-0 flex-1 basis-48 truncate text-sm">{member.email}</span>
      <RoleSelect label={`Role of ${member.email}`} role={member.role} disabled={pending} onChange={(role) => save({ role })} />
      <div>
        <MergeSwitch role={member.role} canMerge={member.canMerge} disabled={pending} onChange={(canMerge) => save({ canMerge })} />
      </div>
      <RemoveButton email={member.email} disabled={pending} onRemove={() => run(() => removeMember(member.email))} />
    </li>
  );
}

const NEW: MemberInput = { email: "", role: "member", canMerge: false };

function AddMember({ taken }: { taken: readonly string[] }) {
  const { pending, run } = useTeamAction();
  const [draft, setDraft] = useState(NEW);
  const email = draft.email.trim().toLowerCase();
  // Saving an address that is listed would change that person without saying so.
  const listed = taken.includes(email);
  return (
    <form
      className="flex flex-col gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        if (email && !listed) run(() => saveMember(draft), () => setDraft(NEW));
      }}
    >
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <Input
          type="email"
          required
          aria-label="Email"
          placeholder="teammate@example.com"
          className="min-w-0 flex-1 basis-48"
          value={draft.email}
          disabled={pending}
          onChange={(event) => setDraft({ ...draft, email: event.target.value })}
        />
        <RoleSelect label="Role" role={draft.role} disabled={pending} onChange={(role) => setDraft({ ...draft, role })} />
        <div>
          <MergeSwitch role={draft.role} canMerge={draft.canMerge} disabled={pending} onChange={(canMerge) => setDraft({ ...draft, canMerge })} />
        </div>
        <Button type="submit" disabled={!email || listed} loading={pending}>
          <UserPlusIcon data-icon="inline-start" />
          Add
        </Button>
      </div>
      {listed && (
        <p role="alert" className="text-sm text-destructive">
          {email} is already on the team.
        </p>
      )}
    </form>
  );
}

/** Who may open the panel and what each may do. Owners only; app/actions/team.ts checks again. */
export function Team({ owners, members }: { owners: readonly string[]; members: readonly MemberInput[] }) {
  return (
    <>
      <PanelHeader title="Team" />
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex w-full max-w-6xl flex-col divide-y p-4 md:p-8">
          <SettingsSection id="owners" title="Owners" description="Can do everything, settings, repositories and this page included. Set in FACTORY_OWNER_EMAILS where the panel is deployed.">
            <ul className="divide-y rounded-lg border bg-card">
              {owners.map((email) => (
                <li key={email} className="flex items-center gap-4 p-3 text-sm">
                  <span className="min-w-0 flex-1 truncate">{email}</span>
                  <Badge variant="outline" className="rounded-md font-normal">
                    {ROLE_LABELS.owner}
                  </Badge>
                </li>
              ))}
            </ul>
          </SettingsSection>
          <SettingsSection
            id="members"
            title="Members"
            description={
              <dl className="flex flex-col gap-2">
                {MEMBER_ROLES.map((role) => (
                  <div key={role}>
                    <dt className="font-medium text-foreground">{ROLE_LABELS[role]}</dt>
                    <dd>{ROLE_HINTS[role]}</dd>
                  </div>
                ))}
                <div>
                  <dt className="font-medium text-foreground">Can merge</dt>
                  <dd>Lets a member approve a pull request. In a repository set to merge when confident, the factory still merges on its own, whoever started the task.</dd>
                </div>
              </dl>
            }
          >
            <div className="flex flex-col gap-4">
              <AddMember taken={[...owners, ...members.map((m) => m.email)]} />
              {members.length > 0 ? (
                <ul className="divide-y rounded-lg border bg-card">
                  {members.map((member) => (
                    <MemberLine key={member.email} member={member} />
                  ))}
                </ul>
              ) : (
                <p className="text-sm text-muted-foreground">Nobody but the owners yet.</p>
              )}
              <p className="text-sm text-pretty text-muted-foreground">
                Adding an email sends nothing. The person also needs an account with that email, and sign-up is off unless you turn it on; docs/operations.md has the steps.
              </p>
            </div>
          </SettingsSection>
        </div>
      </div>
    </>
  );
}
