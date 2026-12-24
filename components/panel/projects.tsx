"use client";

import { PlusIcon, UserPlusIcon } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { deleteProject, removeProjectPerson, saveProject, saveProjectPerson } from "@/app/actions/projects";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogClose, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogPopup, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty";
import { Field, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { mayManage, PROJECT_ROLES, ROLE_HINTS, ROLE_LABELS, type ProjectRole } from "@/lib/auth/roles";
import type { Project, ProjectPerson } from "@/lib/projects";
import { cn } from "@/lib/utils";
import { useAccess, useCan } from "./access";
import { PanelHeader } from "./panel-header";
import { ConfirmButton, FixedLine, NO_INVITE, useTeamAction } from "./people";
import { SettingsSection } from "./settings-section";

/** A registered repository, by the project it is in. */
type ProjectRepo = { repo: string; name: string; project: string | null };

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

function RoleSelect({ label, project, role, disabled, onChange }: { label: string; project: string; role: ProjectRole; disabled: boolean; onChange: (role: ProjectRole) => void }) {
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

function MergeSwitch({ role, canMerge, disabled, onChange }: { role: ProjectRole; canMerge: boolean; disabled: boolean; onChange: (canMerge: boolean) => void }) {
  return (
    <Field className="flex-row items-center gap-2">
      <Switch checked={role === "owner" || (role === "member" && canMerge)} disabled={disabled || role !== "member"} onCheckedChange={onChange} />
      <FieldLabel className="font-normal">Can merge</FieldLabel>
    </Field>
  );
}

function PersonLine({ project, person }: { project: Project; person: ProjectPerson }) {
  const { pending, run } = useTeamAction();
  const mayChange = mayManage(useAccess(), project.id, person.role);
  const save = (change: Partial<ProjectPerson>) => run(() => saveProjectPerson({ project: project.id, ...person, ...change }));
  if (!mayChange) return <FixedLine email={person.email} role={ROLE_LABELS[person.role]} />;
  return (
    <li className="flex flex-wrap items-center gap-x-4 gap-y-2 p-3">
      <span className="min-w-0 flex-1 basis-48 truncate text-sm">{person.email}</span>
      <RoleSelect label={`Role of ${person.email}`} project={project.id} role={person.role} disabled={pending} onChange={(role) => save({ role })} />
      <div>
        <MergeSwitch role={person.role} canMerge={person.canMerge} disabled={pending} onChange={(canMerge) => save({ canMerge })} />
      </div>
      <ConfirmButton
        title={`Remove ${person.email}?`}
        description={`They no longer see anything of ${project.name}. Tasks they filed or are assigned to stay as they are, and they keep their other projects.`}
        action="Remove"
        disabled={pending}
        onConfirm={() => run(() => removeProjectPerson({ project: project.id, email: person.email }))}
      />
    </li>
  );
}

const NEW: ProjectPerson = { email: "", role: "member", canMerge: false };

function AddPerson({ project }: { project: Project }) {
  const { pending, run } = useTeamAction();
  const [draft, setDraft] = useState(NEW);
  const email = draft.email.trim().toLowerCase();
  // Saving an address that is listed would change that person without saying so.
  const listed = project.people.some((p) => p.email === email);
  return (
    <form
      className="flex flex-col gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        if (email && !listed) run(() => saveProjectPerson({ project: project.id, ...draft }), () => setDraft(NEW));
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
        <RoleSelect label="Role" project={project.id} role={draft.role} disabled={pending} onChange={(role) => setDraft({ ...draft, role })} />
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
          {email} is already on this project.
        </p>
      )}
    </form>
  );
}

/** The repositories to pick from; one that is in another project says so, since picking it moves it. */
function RepoPicks({
  repos,
  projects,
  id,
  picked,
  disabled,
  onChange,
}: {
  repos: readonly ProjectRepo[];
  projects: readonly Project[];
  /** The project being edited; null for a new one. */
  id: string | null;
  picked: readonly string[];
  disabled: boolean;
  onChange: (picked: string[]) => void;
}) {
  if (repos.length === 0) return <p className="text-sm text-muted-foreground">No repository is registered yet. Add one on the Repositories page.</p>;
  return (
    <ul aria-label="Repositories" className="divide-y rounded-lg border bg-card">
      {repos.map((r) => {
        const other = r.project !== null && r.project !== id ? projects.find((p) => p.id === r.project) : undefined;
        return (
          <li key={r.repo}>
            <label className="flex items-center gap-3 p-3 text-sm">
              <Checkbox checked={picked.includes(r.repo)} disabled={disabled} onCheckedChange={(on) => onChange(on ? [...picked, r.repo] : picked.filter((repo) => repo !== r.repo))} />
              <span className="min-w-0 flex-1 truncate">
                {r.name} <span className="font-mono text-xs text-muted-foreground">{r.repo}</span>
              </span>
              {other && <span className={cn("shrink-0 text-xs", picked.includes(r.repo) ? "text-warning" : "text-muted-foreground")}>{picked.includes(r.repo) ? `Moves here from ${other.name}` : `In ${other.name}`}</span>}
            </label>
          </li>
        );
      })}
    </ul>
  );
}

function NewProject({ repos, projects }: { repos: readonly ProjectRepo[]; projects: readonly Project[] }) {
  const { pending, run } = useTeamAction();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [picked, setPicked] = useState<string[]>([]);
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (pending) return;
        setOpen(next);
        if (!next) return;
        setName("");
        setPicked([]);
      }}
    >
      <DialogTrigger render={<Button size="sm" />}>
        <PlusIcon data-icon="inline-start" />
        New project
      </DialogTrigger>
      <DialogPopup className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>New project</DialogTitle>
          <DialogDescription>A set of repositories and the people who work in them. A repository is in one project at most.</DialogDescription>
        </DialogHeader>
        <form
          className="contents"
          onSubmit={(event) => {
            event.preventDefault();
            run(() => saveProject({ id: null, name, repos: picked }), () => setOpen(false));
          }}
        >
          <DialogPanel className="flex flex-col gap-5">
            <Field>
              <FieldLabel htmlFor="new-project-name">Name</FieldLabel>
              <Input id="new-project-name" required maxLength={60} value={name} disabled={pending} onChange={(event) => setName(event.target.value)} autoFocus />
            </Field>
            <RepoPicks repos={repos} projects={projects} id={null} picked={picked} disabled={pending} onChange={setPicked} />
          </DialogPanel>
          <DialogFooter>
            <DialogClose disabled={pending} render={<Button variant="outline" />}>
              Cancel
            </DialogClose>
            <Button type="submit" disabled={name.trim() === ""} loading={pending}>
              Create
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}

/** The project's name and repositories, which only an admin changes. */
function ProjectForm({ project, repos, projects }: { project: Project; repos: readonly ProjectRepo[]; projects: readonly Project[] }) {
  const { pending, run } = useTeamAction();
  const [name, setName] = useState(project.name);
  const [picked, setPicked] = useState<string[]>(project.repos);
  const changed = name.trim() !== project.name || picked.length !== project.repos.length || picked.some((repo) => !project.repos.includes(repo));
  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        run(() => saveProject({ id: project.id, name, repos: picked }));
      }}
    >
      <Field>
        <FieldLabel htmlFor="project-name">Name</FieldLabel>
        <Input id="project-name" required maxLength={60} value={name} disabled={pending} onChange={(event) => setName(event.target.value)} />
      </Field>
      <RepoPicks repos={repos} projects={projects} id={project.id} picked={picked} disabled={pending} onChange={setPicked} />
      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" size="sm" disabled={!changed || name.trim() === ""} loading={pending}>
          Save
        </Button>
        <ConfirmButton
          label="Delete project"
          title={`Delete ${project.name}?`}
          description="Its people lose what they had in it. Its repositories and their tasks stay, and only admins see them until another project has them."
          action="Delete"
          disabled={pending}
          onConfirm={() => run(() => deleteProject(project.id))}
        />
      </div>
    </form>
  );
}

function ProjectDetail({ project, repos, projects }: { project: Project; repos: readonly ProjectRepo[]; projects: readonly Project[] }) {
  const admin = useCan("admin");
  return (
    <div className="flex flex-col divide-y">
      <SettingsSection
        id="repos"
        title="Repositories"
        description={admin ? "The tasks of a repository belong to its project. One in no project is the admins' alone." : "An admin decides which repositories are in the project. Their rules and secrets are on the Repositories page."}
      >
        {admin ? (
          // Keyed by what is saved, so a save or someone else's change shows.
          <ProjectForm key={`${project.name}\n${project.repos.join("\n")}`} project={project} repos={repos} projects={projects} />
        ) : project.repos.length > 0 ? (
          <ul className="divide-y rounded-lg border bg-card">
            {repos
              .filter((r) => r.project === project.id)
              .map((r) => (
                <li key={r.repo} className="p-3 text-sm">
                  <Link href={`/repositories?${new URLSearchParams({ repo: r.repo })}`} className="underline-offset-2 hover:underline">
                    {r.name} <span className="font-mono text-xs text-muted-foreground">{r.repo}</span>
                  </Link>
                </li>
              ))}
          </ul>
        ) : (
          <p className="text-sm text-muted-foreground">No repositories yet.</p>
        )}
      </SettingsSection>
      <SettingsSection
        id="people"
        title="People"
        description={
          <dl className="flex flex-col gap-2">
            {PROJECT_ROLES.map((role) => (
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
          <AddPerson key={project.id} project={project} />
          {project.people.length > 0 ? (
            <ul className="divide-y rounded-lg border bg-card">
              {project.people.map((person) => (
                <PersonLine key={person.email} project={project} person={person} />
              ))}
            </ul>
          ) : (
            <p className="text-sm text-muted-foreground">Nobody but the admins yet.</p>
          )}
          <p className="text-sm text-pretty text-muted-foreground">
            {!admin && "Only an admin adds or changes owners. "}
            {NO_INVITE}
          </p>
        </div>
      </SettingsSection>
    </div>
  );
}

/** The projects the viewer runs, each with its repositories and people; app/actions/projects.ts checks again. */
export function Projects({ projects, repos, selected }: { projects: readonly Project[]; repos: readonly ProjectRepo[]; selected: string | undefined }) {
  const admin = useCan("admin");
  const project = projects.find((p) => p.id === selected) ?? projects[0];
  const loose = repos.filter((r) => r.project === null).length;
  return (
    <>
      <PanelHeader title="Projects" actions={admin && <NewProject repos={repos} projects={projects} />} />
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex w-full max-w-6xl flex-col gap-6 p-4 md:p-8">
          {project ? (
            <>
              <nav aria-label="Projects" className="flex flex-wrap gap-2">
                {projects.map((p) => (
                  <Button key={p.id} size="sm" variant={p.id === project.id ? "secondary" : "ghost"} render={<Link href={`/projects?project=${p.id}`} aria-current={p.id === project.id ? "page" : undefined} />}>
                    {p.name}
                    <span className="text-xs text-muted-foreground tabular-nums">{plural(p.repos.length, "repo", "repos")}</span>
                  </Button>
                ))}
              </nav>
              <ProjectDetail key={project.id} project={project} repos={repos} projects={projects} />
            </>
          ) : (
            <Empty className="border">
              <EmptyHeader>
                <EmptyTitle>No projects yet</EmptyTitle>
                <EmptyDescription>Until a repository is in a project, only admins see its tasks. Make one to add the people who work in it.</EmptyDescription>
              </EmptyHeader>
            </Empty>
          )}
          {admin && project && loose > 0 && <p className="text-sm text-muted-foreground">{plural(loose, "repository is", "repositories are")} in no project, so only admins see {loose === 1 ? "its" : "their"} tasks.</p>}
        </div>
      </div>
    </>
  );
}
