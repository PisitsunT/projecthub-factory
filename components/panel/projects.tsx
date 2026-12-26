"use client";

import { PlusIcon, UserPlusIcon, XIcon } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useRef, useState, type ReactNode } from "react";
import { deleteProject, moveRepository, removeProjectPerson, saveProject, saveProjectPerson } from "@/app/actions/projects";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogClose, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogPopup, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty";
import { Field, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsList, TabsPanel, TabsTab } from "@/components/ui/tabs";
import { mayManage, PROJECT_ROLES, ROLE_HINTS, ROLE_LABELS, type ProjectRole } from "@/lib/auth/roles";
import type { Project, ProjectPerson } from "@/lib/projects";
import { cn } from "@/lib/utils";
import { useAccess, useCan } from "./access";
import { PanelHeader } from "./panel-header";
import { ConfirmButton, FixedLine, NO_INVITE, useTeamAction } from "./people";
import { useRowKeys } from "./row-keys";

/** A registered repository, the project it is in and its jobs that are not over. */
type ProjectRepo = { repo: string; name: string; project: string | null; open: number };

type Tab = "repositories" | "people" | "settings";

const LIST = "/projects";
const LOOSE_HREF = `${LIST}?loose=1`;
/** The row of the repositories in no project; a project's row has its id. */
const LOOSE = "no-project";
const itemHref = (id: string) => (id === LOOSE ? LOOSE_HREF : `${LIST}?${new URLSearchParams({ project: id })}`);
const ownersOf = (project: Project) => project.people.filter((p) => p.role === "owner").map((p) => p.email);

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

/** For a member; an owner always may and a viewer never does. */
function MergeSwitch({ canMerge, disabled, onChange }: { canMerge: boolean; disabled: boolean; onChange: (canMerge: boolean) => void }) {
  return (
    <Field className="w-auto flex-row items-center gap-2">
      <Switch checked={canMerge} disabled={disabled} onCheckedChange={onChange} />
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
    <li className="flex items-center gap-3 p-3">
      <div className="flex min-w-0 flex-1 flex-col gap-2">
        <span title={person.email} className="truncate text-sm">
          {person.email}
        </span>
        {person.role === "member" && <MergeSwitch canMerge={person.canMerge} disabled={pending} onChange={(canMerge) => save({ canMerge })} />}
      </div>
      <RoleSelect label={`Role of ${person.email}`} project={project.id} role={person.role} disabled={pending} onChange={(role) => save({ role })} />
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
          className="basis-full"
          value={draft.email}
          disabled={pending}
          onChange={(event) => setDraft({ ...draft, email: event.target.value })}
        />
        <RoleSelect label="Role" project={project.id} role={draft.role} disabled={pending} onChange={(role) => setDraft({ ...draft, role })} />
        {draft.role === "member" && <MergeSwitch canMerge={draft.canMerge} disabled={pending} onChange={(canMerge) => setDraft({ ...draft, canMerge })} />}
        <Button type="submit" className="ms-auto" disabled={!email || listed} loading={pending}>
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
  picked,
  disabled,
  onChange,
}: {
  repos: readonly ProjectRepo[];
  projects: readonly Project[];
  picked: readonly string[];
  disabled: boolean;
  onChange: (picked: string[]) => void;
}) {
  if (repos.length === 0) return <p className="text-sm text-muted-foreground">No repository is registered yet. Add one on the Repositories page.</p>;
  return (
    <ul aria-label="Repositories" className="divide-y rounded-lg border bg-card">
      {repos.map((r) => {
        const other = projects.find((p) => p.id === r.project);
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
  const router = useRouter();
  const create = () => {
    let id: string | undefined;
    run(
      async () => {
        const outcome = await saveProject({ id: null, name, repos: picked });
        if (outcome.ok) id = outcome.id;
        return outcome;
      },
      () => {
        setOpen(false);
        if (id) router.push(itemHref(id), { scroll: false });
      },
    );
  };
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
            create();
          }}
        >
          <DialogPanel className="flex flex-col gap-5">
            <Field>
              <FieldLabel htmlFor="new-project-name">Name</FieldLabel>
              <Input id="new-project-name" required maxLength={60} value={name} disabled={pending} onChange={(event) => setName(event.target.value)} autoFocus />
            </Field>
            <RepoPicks repos={repos} projects={projects} picked={picked} disabled={pending} onChange={setPicked} />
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

/** Finds a repository and moves it here. One that is in another project asks first, since that project's people lose sight of its work. */
function AddRepo({ project, repos, projects }: { project: Project; repos: readonly ProjectRepo[]; projects: readonly Project[] }) {
  const { pending, run } = useTeamAction();
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState("");
  const [asking, setAsking] = useState<ProjectRepo | null>(null);
  const text = filter.trim().toLowerCase();
  const others = repos.filter((r) => r.project !== project.id);
  const shown = others.filter((r) => `${r.name} ${r.repo}`.toLowerCase().includes(text)).sort((a, b) => Number(a.project !== null) - Number(b.project !== null));
  const nameOf = (id: string | null) => projects.find((p) => p.id === id)?.name ?? "another project";
  const move = (r: ProjectRepo) => run(() => moveRepository({ repo: r.repo, from: r.project, to: project.id }), () => setOpen(false));
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (pending) return;
        setOpen(next);
        if (!next) return;
        setFilter("");
        setAsking(null);
      }}
    >
      <DialogTrigger render={<Button size="sm" variant="outline" className="self-start" />}>
        <PlusIcon data-icon="inline-start" />
        Add repository
      </DialogTrigger>
      <DialogPopup className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{asking ? `Move ${asking.name} here?` : `Add a repository to ${project.name}`}</DialogTitle>
          <DialogDescription>
            {asking
              ? `It leaves ${nameOf(asking.project)} with all its tasks and jobs. The people of that project who aren't in ${project.name} no longer see them.`
              : "Its tasks and jobs come with it. One that isn't listed is added on the Repositories page first."}
          </DialogDescription>
        </DialogHeader>
        {asking ? (
          <DialogFooter>
            <Button variant="outline" disabled={pending} onClick={() => setAsking(null)}>
              Back
            </Button>
            <Button loading={pending} onClick={() => move(asking)}>
              Move
            </Button>
          </DialogFooter>
        ) : (
          <DialogPanel className="flex flex-col gap-3">
            <Input value={filter} onChange={(event) => setFilter(event.target.value)} placeholder="Filter repositories" aria-label="Filter repositories" autoFocus />
            {shown.length > 0 ? (
              <ul aria-label="Repositories to add" className="max-h-80 divide-y overflow-y-auto rounded-lg border">
                {shown.map((r) => (
                  <li key={r.repo}>
                    <button
                      type="button"
                      disabled={pending}
                      onClick={() => (r.project === null ? move(r) : setAsking(r))}
                      className="flex w-full items-center gap-3 px-3 py-2 text-left text-sm outline-none hover:bg-accent/60 focus-visible:bg-accent disabled:opacity-64"
                    >
                      <RepoName repo={r} />
                      <span className="max-w-40 shrink-0 truncate text-xs text-muted-foreground">{r.project === null ? "No project" : `In ${nameOf(r.project)}`}</span>
                    </button>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-sm text-muted-foreground">{others.length === 0 ? "Every registered repository is in this project already." : "No repository matches."}</p>
            )}
          </DialogPanel>
        )}
      </DialogPopup>
    </Dialog>
  );
}

function RepoName({ repo }: { repo: ProjectRepo }) {
  return (
    <span className="min-w-0 flex-1 truncate">
      {repo.name} <span className="font-mono text-xs text-muted-foreground">{repo.repo}</span>
    </span>
  );
}

function RepoLink({ repo }: { repo: ProjectRepo }) {
  return (
    <Link href={`/repositories?${new URLSearchParams({ repo: repo.repo })}`} className="flex min-w-0 flex-1 underline-offset-2 hover:underline">
      <RepoName repo={repo} />
    </Link>
  );
}

function Repos({ project, repos, projects }: { project: Project; repos: readonly ProjectRepo[]; projects: readonly Project[] }) {
  const admin = useCan("admin");
  const { pending, run } = useTeamAction();
  const own = repos.filter((r) => r.project === project.id);
  return (
    <>
      {admin && <AddRepo project={project} repos={repos} projects={projects} />}
      {own.length > 0 ? (
        <ul aria-label="Repositories" className="divide-y rounded-lg border">
          {own.map((r) => (
            <li key={r.repo} className="flex min-h-11 items-center gap-3 px-3 py-1.5 text-sm">
              <RepoLink repo={r} />
              {admin && (
                <ConfirmButton
                  title={`Take ${r.name} out of ${project.name}?`}
                  description="It is then in no project: its tasks and jobs stay, and only admins see them until another project has it."
                  action="Take out"
                  disabled={pending}
                  onConfirm={() => run(() => moveRepository({ repo: r.repo, from: project.id, to: null }))}
                />
              )}
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-sm text-muted-foreground">No repositories yet.</p>
      )}
      {!admin && <p className="text-sm text-pretty text-muted-foreground">An admin decides which repositories are in the project. Their rules and secrets are on the Repositories page.</p>}
    </>
  );
}

function People({ project }: { project: Project }) {
  const admin = useCan("admin");
  return (
    <>
      <AddPerson project={project} />
      {project.people.length > 0 ? (
        <ul aria-label="People" className="divide-y rounded-lg border">
          {project.people.map((person) => (
            <PersonLine key={person.email} project={project} person={person} />
          ))}
        </ul>
      ) : (
        <p className="text-sm text-muted-foreground">Nobody but the admins yet.</p>
      )}
      <details className="text-sm text-pretty text-muted-foreground">
        <summary className="cursor-pointer hover:text-foreground">What each role can do</summary>
        <dl className="flex flex-col gap-2 pt-2">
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
      </details>
      <p className="text-sm text-pretty text-muted-foreground">
        {!admin && "Only an admin adds or changes owners. "}
        {NO_INVITE}
      </p>
    </>
  );
}

function ProjectSettings({ project }: { project: Project }) {
  const { pending, run } = useTeamAction();
  const [name, setName] = useState(project.name);
  return (
    <>
      <form
        className="flex flex-col gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          run(() => saveProject({ id: project.id, name }));
        }}
      >
        <Field>
          <FieldLabel htmlFor="project-name">Name</FieldLabel>
          <Input id="project-name" required maxLength={60} value={name} disabled={pending} onChange={(event) => setName(event.target.value)} />
        </Field>
        <Button type="submit" size="sm" className="self-start" disabled={name.trim() === "" || name.trim() === project.name} loading={pending}>
          Save
        </Button>
      </form>
      <div className="flex flex-col items-start gap-3 border-t pt-4">
        <p className="text-sm text-pretty text-muted-foreground">Deleting it keeps its repositories and their tasks. Only admins see them until another project has them.</p>
        <ConfirmButton
          label="Delete project"
          title={`Delete ${project.name}?`}
          description="Its people lose what they had in it. Its repositories and their tasks stay, and only admins see them until another project has them."
          action="Delete"
          disabled={pending}
          onConfirm={() => run(() => deleteProject(project.id))}
        />
      </div>
    </>
  );
}

function Pane({ title, line, children }: { title: string; line: ReactNode; children: ReactNode }) {
  return (
    <aside aria-label={`${title} details`} className="flex min-h-0 min-w-0 flex-col overflow-y-auto bg-card lg:border-l">
      <div className="flex items-start gap-2 px-4.5 pt-4 pb-2">
        <div className="min-w-0 flex-1">
          <h2 className="text-base font-semibold break-words">{title}</h2>
          <p className="text-sm break-words text-muted-foreground">{line}</p>
        </div>
        <Button render={<Link href={LIST} scroll={false} />} variant="ghost" size="icon-sm" aria-label="Close">
          <XIcon />
        </Button>
      </div>
      {children}
    </aside>
  );
}

const PANEL = "flex flex-col gap-4 px-4.5 py-4";

function ProjectPane({ project, repos, projects, tab, onTab }: { project: Project; repos: readonly ProjectRepo[]; projects: readonly Project[]; tab: Tab; onTab: (tab: Tab) => void }) {
  const admin = useCan("admin");
  const owners = ownersOf(project);
  return (
    <Pane title={project.name} line={owners.length > 0 ? `Owned by ${owners.join(", ")}` : <span className="text-warning">No owner yet</span>}>
      <Tabs value={tab === "settings" && !admin ? "repositories" : tab} onValueChange={(next) => onTab(next as Tab)}>
        <TabsList aria-label={project.name} className="px-2.5">
          <TabsTab value="repositories">
            Repositories <span className="text-xs text-muted-foreground tabular-nums">{project.repos.length}</span>
          </TabsTab>
          <TabsTab value="people">
            People <span className="text-xs text-muted-foreground tabular-nums">{project.people.length}</span>
          </TabsTab>
          {admin && <TabsTab value="settings">Settings</TabsTab>}
        </TabsList>
        <TabsPanel value="repositories" className={PANEL}>
          <Repos project={project} repos={repos} projects={projects} />
        </TabsPanel>
        <TabsPanel value="people" className={PANEL}>
          <People project={project} />
        </TabsPanel>
        {admin && (
          <TabsPanel value="settings" className={PANEL}>
            {/* Keyed by what is saved, so a save or someone else's change shows. */}
            <ProjectSettings key={project.name} project={project} />
          </TabsPanel>
        )}
      </Tabs>
    </Pane>
  );
}

/** The repositories only admins see, each with where to put it. */
function LoosePane({ repos, projects }: { repos: readonly ProjectRepo[]; projects: readonly Project[] }) {
  const { pending, run } = useTeamAction();
  const items = projects.map((p) => ({ value: p.id, label: p.name }));
  return (
    <Pane title="No project" line="Only admins see the tasks of these repositories.">
      <div className={PANEL}>
        {repos.length > 0 ? (
          <ul aria-label="Repositories" className="divide-y rounded-lg border">
            {repos.map((r) => (
              <li key={r.repo} className="flex min-h-11 items-center gap-3 px-3 py-1.5 text-sm">
                <RepoLink repo={r} />
                {items.length > 0 && (
                  <Select items={items} value={null} disabled={pending} onValueChange={(to) => to && run(() => moveRepository({ repo: r.repo, from: null, to }))}>
                    <SelectTrigger aria-label={`Move ${r.name} to a project`} size="sm" className="w-36 min-w-0 shrink-0">
                      <SelectValue placeholder="Move to…" />
                    </SelectTrigger>
                    <SelectPopup>
                      {items.map((item) => (
                        <SelectItem key={item.value} value={item.value}>
                          {item.label}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                )}
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-sm text-muted-foreground">Every repository is in a project.</p>
        )}
      </div>
    </Pane>
  );
}

function Row({ id, name, owners, repos, people, jobs, open, cursor, onFocus }: { id: string; name: ReactNode; owners: ReactNode; repos: number; people?: number; jobs: number; open: boolean; cursor: boolean; onFocus: () => void }) {
  return (
    <li className="border-b">
      <Link
        href={itemHref(id)}
        scroll={false}
        data-row={id}
        onFocus={onFocus}
        aria-current={open ? "true" : undefined}
        className={cn(
          "relative flex h-9 items-center gap-3 px-4 outline-none transition-colors duration-150 hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset @3xl:px-5",
          open ? "bg-accent" : cursor && "bg-accent/60",
        )}
      >
        {cursor && <span aria-hidden className="absolute inset-y-0 left-0 w-0.5 bg-foreground" />}
        <span className="min-w-0 flex-1 truncate font-medium">{name}</span>
        <span className="hidden w-56 shrink-0 truncate text-xs text-muted-foreground @2xl:block">{owners}</span>
        <span className={cn("w-14 shrink-0 text-right text-xs tabular-nums", repos === 0 ? "text-warning" : "text-muted-foreground")}>{plural(repos, "repo", "repos")}</span>
        <span className="hidden w-16 shrink-0 text-right text-xs text-muted-foreground tabular-nums @md:block">{people !== undefined && plural(people, "person", "people")}</span>
        <span className="hidden w-14 shrink-0 text-right text-xs text-muted-foreground tabular-nums @md:block">{jobs} open</span>
      </Link>
    </li>
  );
}

/** What an admin still has to set up. */
const SHOWN = {
  all: { label: "All", test: () => true },
  ownerless: { label: "No owner", test: (p: Project) => ownersOf(p).length === 0 },
  empty: { label: "No repositories", test: (p: Project) => p.repos.length === 0 },
} as const;
type Shown = keyof typeof SHOWN;

/** The projects the viewer runs, and the picked one's repositories and people beside them; app/actions/projects.ts checks again. */
export function Projects({
  projects,
  repos,
  selected,
  looseOpen,
}: {
  projects: readonly Project[];
  repos: readonly ProjectRepo[];
  selected: string | undefined;
  /** The repositories in no project are open instead of a project. */
  looseOpen: boolean;
}) {
  const admin = useCan("admin");
  const [search, setSearch] = useState("");
  const [shown, setShown] = useState<Shown>("all");
  // Kept while going from one project to the next.
  const [tab, setTab] = useState<Tab>("repositories");
  const project = projects.find((p) => p.id === selected);
  const loose = repos.filter((r) => r.project === null);
  const showLoose = admin && looseOpen && !project;
  const open = project !== undefined || showLoose;
  const listRef = useRef<HTMLDivElement>(null);
  const [cursor, setCursor] = useState<string | null>(project?.id ?? (showLoose ? LOOSE : null));
  useRowKeys(listRef, { cursor, setCursor, hrefOf: itemHref, closeHref: open ? LIST : null });

  const jobsOf = (list: readonly ProjectRepo[]) => list.reduce((sum, r) => sum + r.open, 0);
  const text = search.trim().toLowerCase();
  const matches = (p: Project) => [p.name, ...p.people.map((m) => m.email), ...repos.filter((r) => r.project === p.id).flatMap((r) => [r.name, r.repo])].some((s) => s.toLowerCase().includes(text));
  const rows = projects.filter((p) => SHOWN[shown].test(p) && matches(p));
  const looseRow = admin && loose.length > 0 && shown === "all" && (text === "" || loose.some((r) => `${r.name} ${r.repo}`.toLowerCase().includes(text)));

  return (
    <>
      <PanelHeader title="Projects" actions={admin && <NewProject repos={repos} projects={projects} />} />
      <div className={cn("grid min-h-0 flex-1", open ? "grid-cols-1 lg:grid-cols-[minmax(0,1fr)_440px] xl:grid-cols-[minmax(0,1fr)_520px]" : "grid-cols-1")}>
        {/* On a narrow screen the open project takes the whole page. */}
        <div className={cn("flex min-h-0 min-w-0 flex-col", open && "max-lg:hidden")}>
          {projects.length > 0 && (
            <div className="flex shrink-0 flex-wrap items-center gap-2 border-b px-4 py-2">
              <Input type="search" size="sm" className="min-w-0 flex-1 basis-56" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Search projects, repositories or people" aria-label="Search projects" />
              {admin && (
                <div role="group" aria-label="Show" className="flex gap-1">
                  {(Object.keys(SHOWN) as Shown[]).map((key) => (
                    <Button key={key} size="sm" variant={key === shown ? "secondary" : "ghost"} aria-pressed={key === shown} onClick={() => setShown(key)}>
                      {SHOWN[key].label}
                      <span className="text-xs text-muted-foreground tabular-nums">{projects.filter(SHOWN[key].test).length}</span>
                    </Button>
                  ))}
                </div>
              )}
            </div>
          )}
          <div ref={listRef} className="@container min-h-0 flex-1 overflow-y-auto">
            <ul aria-label="Projects">
              {looseRow && (
                <Row id={LOOSE} name={<span className="text-warning">No project</span>} owners="Only admins see these" repos={loose.length} jobs={jobsOf(loose)} open={showLoose} cursor={cursor === LOOSE} onFocus={() => setCursor(LOOSE)} />
              )}
              {rows.map((p) => {
                const owners = ownersOf(p);
                return (
                  <Row
                    key={p.id}
                    id={p.id}
                    name={p.name}
                    owners={owners.length > 0 ? owners.join(", ") : <span className="text-warning">No owner</span>}
                    repos={p.repos.length}
                    people={p.people.length}
                    jobs={jobsOf(repos.filter((r) => r.project === p.id))}
                    open={p === project}
                    cursor={cursor === p.id}
                    onFocus={() => setCursor(p.id)}
                  />
                );
              })}
            </ul>
            {projects.length === 0 ? (
              <div className="p-5">
                <Empty className="border">
                  <EmptyHeader>
                    <EmptyTitle>No projects yet</EmptyTitle>
                    <EmptyDescription>Until a repository is in a project, only admins see its tasks. Make one to add the people who work in it.</EmptyDescription>
                  </EmptyHeader>
                </Empty>
              </div>
            ) : (
              rows.length === 0 &&
              !looseRow && (
                <p className="flex flex-wrap items-center gap-2 p-5 text-sm text-muted-foreground">
                  No project matches.
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => {
                      setSearch("");
                      setShown("all");
                    }}
                  >
                    Show all
                  </Button>
                </p>
              )
            )}
          </div>
        </div>
        {project && <ProjectPane key={project.id} project={project} repos={repos} projects={projects} tab={tab} onTab={setTab} />}
        {showLoose && <LoosePane repos={loose} projects={projects} />}
      </div>
    </>
  );
}
