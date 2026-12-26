"use client";

import { PlusIcon, UserPlusIcon } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { removeProjectPerson, saveProjectPerson } from "@/app/actions/projects";
import { addAdmin, removeAdmin, removePerson } from "@/app/actions/team";
import { AlertDialog, AlertDialogClose, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogPopup, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Field, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { ROLE_LABELS, type ProjectAccess, type ProjectRole } from "@/lib/auth/roles";
import type { TeamPerson } from "@/lib/team";
import { useMe } from "./access";
import { ListBar, ListPage, ListRow, NoMatch, Pane, PANE_BODY, plural } from "./list-page";
import { PanelHeader } from "./panel-header";
import { ConfirmButton, MergeSwitch, NO_INVITE, RoleSelect, useTeamAction } from "./people";
import { useRowKeys } from "./row-keys";

type ProjectName = { id: string; name: string };

const LIST = "/team";
const ADD_HREF = `${LIST}?add=1`;
const itemHref = (email: string) => `${LIST}?${new URLSearchParams({ person: email })}`;

const NO_ACCOUNT = "No account yet: they can't sign in until they sign up with this email and enter the code sent to it.";

function ProjectSelect({ id, label, projects, value, disabled, placeholder, onChange }: { id?: string; label?: string; projects: readonly ProjectName[]; value: string | null; disabled: boolean; placeholder?: string; onChange: (project: string) => void }) {
  const items = projects.map((p) => ({ value: p.id, label: p.name }));
  return (
    <Select items={items} value={value} disabled={disabled} onValueChange={(next) => next && onChange(next)}>
      <SelectTrigger id={id} aria-label={label} className="w-full min-w-0">
        <SelectValue placeholder={placeholder} />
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

/** Makes someone an admin or takes it back, once confirmed, since it opens or closes the whole factory to them. */
function AdminSwitch({ person }: { person: TeamPerson }) {
  const { pending, run } = useTeamAction();
  const me = useMe();
  const [asking, setAsking] = useState(false);
  const { email, admin } = person;
  const they = email === me ? "You" : "They";
  const left = person.projects.length > 0 ? `${they} keep the roles in projects.` : `${they} are in no project, so ${they.toLowerCase()} can no longer open the panel.`;
  return (
    <div className="flex items-center gap-4 rounded-lg border p-3">
      <div className="min-w-0 flex-1">
        <p id="admin-switch" className="text-sm font-medium">
          Admin
        </p>
        <p className="text-sm text-pretty text-muted-foreground">
          {admin === "fixed" ? "Set where the panel is deployed, so it can't be changed here." : "Runs the factory: every project, repository and task, the settings and this page."}
        </p>
      </div>
      <Switch aria-labelledby="admin-switch" checked={admin !== null} disabled={pending || admin === "fixed"} onCheckedChange={() => setAsking(true)} />
      <AlertDialog open={asking} onOpenChange={setAsking}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>{admin ? `Take admin away from ${email}?` : `Make ${email} an admin?`}</AlertDialogTitle>
            <AlertDialogDescription>{admin ? left : "They can then do everything in the factory: every project, its settings, and who else is an admin."}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>Cancel</AlertDialogClose>
            <Button
              variant={admin ? "destructive" : "default"}
              onClick={() => {
                setAsking(false);
                run(() => (admin ? removeAdmin(email) : addAdmin(email)));
              }}
            >
              {admin ? "Take away" : "Make admin"}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </div>
  );
}

function RoleLine({ person, project }: { person: TeamPerson; project: ProjectAccess }) {
  const { pending, run } = useTeamAction();
  const save = (change: { role?: ProjectRole; canMerge?: boolean }) => run(() => saveProjectPerson({ project: project.id, email: person.email, role: project.role, canMerge: project.canMerge, ...change }));
  const last = !person.admin && person.projects.length === 1;
  return (
    <li className="flex items-center gap-3 p-3">
      <div className="flex min-w-0 flex-1 flex-col gap-2">
        <Link href={`/projects?${new URLSearchParams({ project: project.id })}`} className="truncate text-sm underline-offset-2 hover:underline">
          {project.name}
        </Link>
        {project.role === "member" && <MergeSwitch canMerge={project.canMerge} disabled={pending} onChange={(canMerge) => save({ canMerge })} />}
      </div>
      <RoleSelect label={`Role in ${project.name}`} project={project.id} role={project.role} disabled={pending} onChange={(role) => save({ role })} />
      <ConfirmButton
        title={`Take ${person.email} out of ${project.name}?`}
        description={`${last ? "It is their only project, so they can no longer open the panel." : person.admin ? "As an admin they still see all of it." : "They no longer see anything of it."} Tasks they filed or are assigned to stay as they are.`}
        action="Take out"
        disabled={pending}
        onConfirm={() => run(() => removeProjectPerson({ project: project.id, email: person.email }))}
      />
    </li>
  );
}

function PersonPane({ person, projects }: { person: TeamPerson; projects: readonly ProjectName[] }) {
  const { pending, run } = useTeamAction();
  const router = useRouter();
  const { email } = person;
  const others = projects.filter((p) => !person.projects.some((mine) => mine.id === p.id));
  return (
    <Pane title={email} closeHref={LIST} line={person.account === false ? <span className="text-warning">{NO_ACCOUNT}</span> : plural(person.open, "open job", "open jobs")}>
      <div className={PANE_BODY}>
        <AdminSwitch person={person} />
        <section aria-labelledby="person-projects" className="flex flex-col gap-3">
          <h3 id="person-projects" className="text-sm font-semibold">
            Projects
          </h3>
          {person.admin && <p className="text-sm text-pretty text-muted-foreground">An admin can do everything in every project. A role here only says who answers for it.</p>}
          {person.projects.length > 0 ? (
            <ul aria-label="Roles in projects" className="divide-y rounded-lg border">
              {person.projects.map((project) => (
                <RoleLine key={project.id} person={person} project={project} />
              ))}
            </ul>
          ) : (
            <p className="text-sm text-muted-foreground">In no project.</p>
          )}
          {others.length > 0 && (
            <ProjectSelect
              label="Add to a project"
              placeholder="Add to a project, as a member…"
              projects={others}
              value={null}
              disabled={pending}
              onChange={(project) => run(() => saveProjectPerson({ project, email, role: "member", canMerge: false }))}
            />
          )}
        </section>
        {person.admin !== "fixed" && (
          <div className="flex flex-col items-start gap-3 border-t pt-4">
            <p className="text-sm text-pretty text-muted-foreground">Removing them takes away every role above. Tasks assigned to them stay so, for someone to hand on.</p>
            <ConfirmButton
              label="Remove from the team"
              title={`Remove ${email} from the team?`}
              description="They lose every role they have and can no longer open the panel. Their machines run nothing until someone else takes them over. Tasks they filed or are assigned to stay as they are."
              action="Remove"
              disabled={pending}
              onConfirm={() => run(() => removePerson(email), () => router.push(LIST, { scroll: false }))}
            />
          </div>
        )}
      </div>
    </Pane>
  );
}

function AddPane({ people, projects }: { people: readonly TeamPerson[]; projects: readonly ProjectName[] }) {
  const { pending, run } = useTeamAction();
  const router = useRouter();
  const [draft, setDraft] = useState("");
  const [picked, setPicked] = useState<string | null>(null);
  const [role, setRole] = useState<ProjectRole>("member");
  const [canMerge, setCanMerge] = useState(false);
  const [asAdmin, setAsAdmin] = useState(false);
  // Without a project there is nothing else to be. One deleted since is not in the list any more.
  const project = projects.find((p) => p.id === picked) ?? projects[0];
  const admin = asAdmin || !project;
  const email = draft.trim().toLowerCase();
  const known = people.find((p) => p.email === email);
  // Saving someone who is there would change what they are without saying so.
  const listed = admin ? known?.admin && "is an admin already." : known?.projects.some((p) => p.id === project.id) && `is in ${project.name} already.`;
  return (
    <Pane title="Add person" closeHref={LIST} line="Everyone on the team is in a project or is an admin.">
      <form
        className={PANE_BODY}
        onSubmit={(event) => {
          event.preventDefault();
          if (email && !listed) run(() => (admin ? addAdmin(email) : saveProjectPerson({ project: project.id, email, role, canMerge })), () => router.push(itemHref(email), { scroll: false }));
        }}
      >
        <Field>
          <FieldLabel htmlFor="add-email">Email</FieldLabel>
          <Input id="add-email" type="email" required placeholder="teammate@example.com" value={draft} disabled={pending} onChange={(event) => setDraft(event.target.value)} autoFocus />
        </Field>
        {!admin && (
          <div className="flex flex-wrap items-end gap-3">
            <Field className="min-w-0 flex-1 basis-40">
              <FieldLabel htmlFor="add-project">Project</FieldLabel>
              <ProjectSelect id="add-project" projects={projects} value={project.id} disabled={pending} onChange={setPicked} />
            </Field>
            <RoleSelect label="Role" project={project.id} role={role} disabled={pending} onChange={setRole} />
          </div>
        )}
        {!admin && role === "member" && <MergeSwitch canMerge={canMerge} disabled={pending} onChange={setCanMerge} />}
        <Field className="w-auto flex-row items-center gap-2 self-start">
          <Switch checked={admin} disabled={pending || !project} onCheckedChange={setAsAdmin} />
          <FieldLabel className="font-normal">Make them an admin instead</FieldLabel>
        </Field>
        {listed && (
          <p role="alert" className="text-sm text-destructive">
            {email} {listed}{" "}
            <Link href={itemHref(email)} scroll={false} className="underline underline-offset-2">
              Open
            </Link>
          </p>
        )}
        <Button type="submit" className="self-start" disabled={!email || Boolean(listed)} loading={pending}>
          <UserPlusIcon data-icon="inline-start" />
          Add
        </Button>
        <p className="text-sm text-pretty text-muted-foreground">{NO_INVITE}</p>
      </form>
    </Pane>
  );
}

const SHOWN = {
  all: { label: "All", test: () => true },
  admins: { label: "Admins", test: (p: TeamPerson) => p.admin !== null },
  owners: { label: "Owners", test: (p: TeamPerson) => p.projects.some((project) => project.role === "owner") },
  unregistered: { label: "No account", test: (p: TeamPerson) => p.account === false },
} as const;
type Shown = keyof typeof SHOWN;

/** Everyone on the team, and what the picked one may do beside them. Admins only; the actions check again. */
export function Team({ people, projects, selected, adding }: { people: readonly TeamPerson[]; projects: readonly ProjectName[]; selected: string | undefined; adding: boolean }) {
  const [search, setSearch] = useState("");
  const [shown, setShown] = useState<Shown>("all");
  const person = people.find((p) => p.email === selected);
  const open = person !== undefined || adding;
  const listRef = useRef<HTMLDivElement>(null);
  const [cursor, setCursor] = useState<string | null>(person?.email ?? null);
  useRowKeys(listRef, { cursor, setCursor, hrefOf: itemHref, closeHref: open ? LIST : null });

  const text = search.trim().toLowerCase();
  const rows = people.filter((p) => SHOWN[shown].test(p) && [p.email, ...p.projects.map((project) => project.name)].some((s) => s.toLowerCase().includes(text)));
  // The accounts couldn't be read, so nobody can be said to have none.
  const filters = (Object.keys(SHOWN) as Shown[]).filter((key) => key !== "unregistered" || people.some((p) => p.account !== null));

  return (
    <>
      <PanelHeader
        title="Team"
        actions={
          <Button size="sm" render={<Link href={ADD_HREF} scroll={false} />}>
            <PlusIcon data-icon="inline-start" />
            Add person
          </Button>
        }
      />
      <ListPage
        open={open}
        bar={
          <ListBar
            search={search}
            onSearch={setSearch}
            label="Search the team"
            placeholder="Search people or projects"
            filters={filters.map((key) => ({ key, label: SHOWN[key].label, count: people.filter(SHOWN[key].test).length }))}
            shown={shown}
            onShown={setShown}
          />
        }
        list={
          <div ref={listRef} className="@container min-h-0 flex-1 overflow-y-auto">
            <ul aria-label="Team">
              {rows.map((p) => (
                <ListRow key={p.email} id={p.email} href={itemHref(p.email)} open={p === person} cursor={cursor === p.email} onFocus={() => setCursor(p.email)}>
                  <span className="min-w-0 flex-1 truncate font-medium">{p.email}</span>
                  {p.account === false && <span className="shrink-0 text-xs text-warning">No account</span>}
                  {p.admin && (
                    <Badge variant="outline" size="sm">
                      Admin
                    </Badge>
                  )}
                  <span className="hidden w-64 shrink-0 truncate text-xs text-muted-foreground @2xl:block">{p.projects.map((project) => `${project.name} · ${ROLE_LABELS[project.role]}`).join(", ") || "No project"}</span>
                  <span className="hidden w-14 shrink-0 text-right text-xs text-muted-foreground tabular-nums @md:block">{p.open} open</span>
                </ListRow>
              ))}
            </ul>
            {rows.length === 0 && (
              <NoMatch
                onReset={() => {
                  setSearch("");
                  setShown("all");
                }}
              >
                Nobody matches.
              </NoMatch>
            )}
          </div>
        }
        pane={person ? <PersonPane key={person.email} person={person} projects={projects} /> : adding && <AddPane people={people} projects={projects} />}
      />
    </>
  );
}
