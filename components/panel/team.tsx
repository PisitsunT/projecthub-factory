"use client";

import { UserPlusIcon } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { addAdmin, removeAdmin } from "@/app/actions/team";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ROLE_LABELS } from "@/lib/auth/roles";
import type { Project } from "@/lib/projects";
import { useMe } from "./access";
import { PanelHeader } from "./panel-header";
import { ConfirmButton, FixedLine, NO_INVITE, useTeamAction } from "./people";
import { SettingsSection } from "./settings-section";

function AdminLine({ email }: { email: string }) {
  const { pending, run } = useTeamAction();
  const me = useMe();
  return (
    <li className="flex items-center gap-4 p-3">
      <span className="min-w-0 flex-1 truncate text-sm">{email}</span>
      <ConfirmButton
        title={`Remove ${email}?`}
        description={`${email === me ? "You are" : "They are"} left with the roles they have in projects, and without one can no longer open the panel.`}
        action="Remove"
        disabled={pending}
        onConfirm={() => run(() => removeAdmin(email))}
      />
    </li>
  );
}

function AddAdmin({ taken }: { taken: readonly string[] }) {
  const { pending, run } = useTeamAction();
  const [draft, setDraft] = useState("");
  const email = draft.trim().toLowerCase();
  const listed = taken.includes(email);
  return (
    <form
      className="flex flex-col gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        if (email && !listed) run(() => addAdmin(email), () => setDraft(""));
      }}
    >
      <div className="flex flex-wrap items-center gap-2">
        <Input
          type="email"
          required
          aria-label="Email"
          placeholder="teammate@example.com"
          className="min-w-0 flex-1 basis-48"
          value={draft}
          disabled={pending}
          onChange={(event) => setDraft(event.target.value)}
        />
        <Button type="submit" disabled={!email || listed} loading={pending}>
          <UserPlusIcon data-icon="inline-start" />
          Add admin
        </Button>
      </div>
      {listed && (
        <p role="alert" className="text-sm text-destructive">
          {email} is an admin already.
        </p>
      )}
    </form>
  );
}

/** Who runs the factory, and who is in which project. Admins only; app/actions/team.ts checks again. */
export function Team({ configured, added, projects }: { configured: readonly string[]; added: readonly string[]; projects: readonly Project[] }) {
  const emails = [...new Set(projects.flatMap((p) => p.people.map((m) => m.email)))].sort();
  return (
    <>
      <PanelHeader title="Team" />
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex w-full max-w-6xl flex-col divide-y p-4 md:p-8">
          <SettingsSection
            id="admins"
            title="Admins"
            description="Run the factory: every project, repository and task, the settings and this page. An admin's role in a project only says who answers for it."
          >
            <div className="flex flex-col gap-4">
              <AddAdmin taken={[...configured, ...added]} />
              <ul className="divide-y rounded-lg border bg-card">
                {configured.map((email) => (
                  <FixedLine key={email} email={email} role="Set where the panel is deployed" />
                ))}
                {added.map((email) => (
                  <AdminLine key={email} email={email} />
                ))}
              </ul>
              <p className="text-sm text-pretty text-muted-foreground">{NO_INVITE}</p>
            </div>
          </SettingsSection>
          <SettingsSection id="people" title="In projects" description="What each person is in each project. Pick a project to change it.">
            {emails.length > 0 ? (
              <ul className="divide-y rounded-lg border bg-card">
                {emails.map((email) => (
                  <li key={email} className="flex flex-wrap items-center gap-x-4 gap-y-2 p-3 text-sm">
                    <span className="min-w-0 flex-1 basis-48 truncate">{email}</span>
                    <span className="flex flex-wrap gap-1.5">
                      {projects.flatMap((project) =>
                        project.people
                          .filter((person) => person.email === email)
                          .map((person) => (
                            <Badge key={project.id} variant="outline" className="rounded-md font-normal" render={<Link href={`/projects?project=${project.id}`} />}>
                              {project.name} · {ROLE_LABELS[person.role]}
                              {person.canMerge && ", can merge"}
                            </Badge>
                          )),
                      )}
                    </span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-sm text-muted-foreground">
                Nobody yet. Make a project on the{" "}
                <Link href="/projects" className="underline underline-offset-2">
                  Projects
                </Link>{" "}
                page and add people there.
              </p>
            )}
          </SettingsSection>
        </div>
      </div>
    </>
  );
}
