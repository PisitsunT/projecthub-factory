"use client";

import { ExternalLinkIcon, LockIcon, PlusIcon } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useId, useState, useTransition } from "react";
import { addableRepositories, addRepository, rebuildRepositoryImage, removeRepositorySecret, retryOnboarding, saveRepositorySecrets } from "@/app/actions/repositories";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogPopup, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Field, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import type { RepoSettingsRow } from "@/db/schema";
import { baseBranch } from "@/lib/base-branch";
import { componentName, IMAGE_COMPONENTS } from "@/lib/machine";
import { parseDetail, secretCommand, STATE_LABELS, stateLine, type OnboardingDetail, type OnboardingState } from "@/lib/onboarding";
import { CHECKS, RECIPE_PATH, type EnvVar } from "@/lib/recipe";
import type { AddableOutcome } from "@/lib/repo-onboarding";
import { cn } from "@/lib/utils";
import { useCan, useCanIn } from "./access";
import { Commands } from "./commands";
import { Section } from "./list-page";
import { ConfirmButton, saying, useTeamAction } from "./people";
import { ShortTime } from "./time";

const BADGE: Record<OnboardingState, "info" | "warning" | "success" | "error"> = {
  analyzing: "info",
  needs_input: "warning",
  building: "info",
  ready: "success",
  rebuilding: "info",
  failed: "error",
};

/** States a runner is working through; the page refreshes itself while any repo is in one. */
export const MOVING: readonly OnboardingState[] = ["analyzing", "building", "rebuilding"];
const REFRESH_MS = 10_000;

export function OnboardingBadge({ state }: { state: OnboardingState }) {
  return (
    <Badge variant={BADGE[state]} size="sm">
      {MOVING.includes(state) && <Spinner className="size-2.5" />}
      {STATE_LABELS[state]}
    </Badge>
  );
}

export function useOnboardingRefresh(registry: readonly RepoSettingsRow[]) {
  const router = useRouter();
  const moving = registry.some((r) => r.onboarding_state && MOVING.includes(r.onboarding_state));
  useEffect(() => {
    if (!moving) return;
    const id = setInterval(() => router.refresh(), REFRESH_MS);
    return () => clearInterval(id);
  }, [moving, router]);
}

type Addable = Extract<AddableOutcome, { ok: true }>;

const NO_PROJECT = "none";

/** Lists the repos the GitHub App reaches that are not registered, and adds the one picked to one of `projects`, those the viewer runs. */
export function AddRepository({ projects }: { projects: readonly { id: string; name: string }[] }) {
  const router = useRouter();
  const admin = useCan("admin");
  const projectItems = [...projects.map((p) => ({ value: p.id, label: p.name })), ...(admin ? [{ value: NO_PROJECT, label: "No project: only admins see it" }] : [])];
  const [project, setProject] = useState<string | null>(null);
  // A project deleted since is not in the list any more.
  const chosen = projectItems.find((item) => item.value === project)?.value ?? projectItems[0]?.value ?? NO_PROJECT;
  const [open, setOpen] = useState(false);
  const [addable, setAddable] = useState<Addable | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [filter, setFilter] = useState("");
  const [pending, startTransition] = useTransition();
  const [adding, setAdding] = useState<string | null>(null);

  const load = () => {
    setFailure(null);
    setAddable(null);
    startTransition(async () => {
      const outcome = await addableRepositories();
      if (outcome.ok) setAddable(outcome);
      else setFailure(outcome.message);
    });
  };
  const add = (repo: string) => {
    setFailure(null);
    setAdding(repo);
    startTransition(async () => {
      const outcome = await addRepository({ repo, ...(chosen !== NO_PROJECT && { project: chosen }) });
      setAdding(null);
      if (!outcome.ok) {
        setFailure(outcome.message);
        return;
      }
      if (outcome.labelNote) setNote(outcome.labelNote);
      else setOpen(false);
      router.push(`/repositories?${new URLSearchParams({ repo })}`, { scroll: false });
      router.refresh();
    });
  };
  const shown = addable?.repos.filter((r) => r.repo.toLowerCase().includes(filter.trim().toLowerCase())) ?? [];

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (pending && adding) return;
        setOpen(next);
        if (next) {
          setNote(null);
          setFilter("");
          load();
        }
      }}
    >
      <DialogTrigger render={<Button size="sm" />}>
        <PlusIcon data-icon="inline-start" />
        Add repository
      </DialogTrigger>
      <DialogPopup className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Add repository</DialogTitle>
          <DialogDescription>
            Pick a repository the factory&apos;s GitHub App can reach. An agent then writes its setup recipe as a pull request, and the factory builds a
            warm sandbox image from it so jobs start fast.
          </DialogDescription>
        </DialogHeader>
        <DialogPanel className="flex flex-col gap-3">
          {note ? (
            <p className="text-sm text-warning">{note}</p>
          ) : (
            <>
              {projectItems.length > 1 && (
                <Field>
                  <FieldLabel htmlFor="add-repository-project">Project</FieldLabel>
                  <Select items={projectItems} value={chosen} disabled={pending} onValueChange={(value) => value !== null && setProject(value)}>
                    <SelectTrigger id="add-repository-project" className="w-full">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectPopup>
                      {projectItems.map((item) => (
                        <SelectItem key={item.value} value={item.value}>
                          {item.label}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </Field>
              )}
              <Input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Filter repositories" aria-label="Filter repositories" autoFocus />
              <div className="max-h-80 min-h-24 overflow-y-auto rounded-md border">
                {!addable && !failure && (
                  <div className="flex h-24 items-center justify-center text-sm text-muted-foreground">
                    <Spinner data-icon="inline-start" />
                    Asking GitHub
                  </div>
                )}
                {addable && shown.length === 0 && (
                  <p className="p-4 text-sm text-muted-foreground">
                    {addable.repos.length === 0 ? "Every repository the app can reach is registered already." : "No repository matches."}
                  </p>
                )}
                <ul aria-label="Repositories the GitHub App can reach">
                  {shown.map((r) => (
                    <li key={r.repo} className="border-b last:border-b-0">
                      <button
                        type="button"
                        disabled={pending}
                        onClick={() => add(r.repo)}
                        className="flex w-full items-center gap-2 px-3 py-2 text-left hover:bg-accent/60 focus-visible:bg-accent focus-visible:outline-none disabled:opacity-64"
                      >
                        <span className="min-w-0 flex-1">
                          <span className="flex items-center gap-1.5 font-mono text-sm">
                            {r.repo}
                            {r.private && <LockIcon className="size-3 text-muted-foreground" aria-label="Private" />}
                          </span>
                          {r.description && <span className="block truncate text-xs text-muted-foreground">{r.description}</span>}
                        </span>
                        {adding === r.repo && <Spinner />}
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            </>
          )}
          {failure && (
            <p role="alert" className="text-sm text-destructive">
              {failure}
            </p>
          )}
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" render={<a href={addable?.manageUrl ?? "https://github.com/settings/installations"} target="_blank" rel="noreferrer" />}>
            Grant access to more repositories
            <ExternalLinkIcon data-icon="inline-end" />
          </Button>
          {note && <Button onClick={() => setOpen(false)}>Done</Button>}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

/** One of the repo's env values: whether it is set, and a way to set, replace and remove it. What is pasted stays in this field until it is sent. */
function Secret({ repo, name, env, set, image, panelTakesSecrets }: { repo: string; name: string; env: EnvVar | undefined; set: boolean; image: boolean; panelTakesSecrets: boolean }) {
  const id = useId();
  const [value, setValue] = useState("");
  const { pending, run } = useTeamAction();
  return (
    <li className="flex flex-col gap-2 p-3 text-sm">
      <div className="flex items-baseline gap-3">
        <label htmlFor={env && panelTakesSecrets ? id : undefined} className="min-w-0 flex-1 font-mono text-xs break-all">
          {name}
        </label>
        <span className={cn("shrink-0 text-xs", set ? "text-success" : env?.required ? "text-warning" : "text-muted-foreground")}>{set ? "Set" : env?.required ? "Missing" : "Optional"}</span>
      </div>
      <p className="text-pretty text-muted-foreground empty:hidden">{env ? env.purpose : "The recipe no longer uses it."}</p>
      {panelTakesSecrets ? (
        <form
          className="flex gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            run(
              () => saying(`${name} is saved.`, saveRepositorySecrets({ repo, values: { [name]: value } })),
              () => setValue(""),
            );
          }}
        >
          {env && (
            <>
              <Input id={id} type="password" autoComplete="off" size="sm" className="min-w-0 flex-1" value={value} onChange={(event) => setValue(event.target.value)} placeholder={set ? "Paste to replace" : "Paste the value"} />
              <Button type="submit" size="sm" variant="outline" disabled={pending || value.trim() === ""}>
                Save
              </Button>
            </>
          )}
          {set && (
            <ConfirmButton
              label="Remove"
              title={`Remove ${name}?`}
              description={`It is deleted from Modal, so new cloud sandboxes don't get it. Ones already running keep it until they end. ${
                !image ? "" : env?.required ? "The image built with it stays in use until you save a new value, since no new one is built before that. " : "The image built with it is replaced by a new one. "
              }If the value leaked, also change it where it came from.`}
              action="Remove"
              disabled={pending}
              onConfirm={() => run(() => saying(`${name} is removed.`, removeRepositorySecret({ repo, name })))}
            />
          )}
        </form>
      ) : (
        <>
          {env && (
            <Commands wrap label={`${set ? "replace" : "set"} ${name}`}>
              {secretCommand(repo, name)}
            </Commands>
          )}
          {set && (
            <>
              <p className="text-muted-foreground">To remove it:</p>
              <Commands wrap label={`remove ${name}`}>{`${secretCommand(repo, name)} --remove`}</Commands>
            </>
          )}
        </>
      )}
    </li>
  );
}

function Secrets({ row, detail, panelTakesSecrets }: { row: RepoSettingsRow; detail: OnboardingDetail; panelTakesSecrets: boolean }) {
  const env = detail.recipe?.env ?? [];
  const set = detail.secretsSet ?? [];
  // One the recipe dropped still holds its value until it is removed.
  const names = [...new Set([...env.map((e) => e.name), ...set])];
  if (names.length === 0) return null;
  return (
    <Section title="Secrets">
      <div className="flex flex-col gap-1 text-sm text-pretty">
        <p className="text-muted-foreground">Values are stored at Modal, not in the repository. The factory keeps only their names.</p>
        <p className="text-warning">Use test values only, never production ones: agents working in this repository can read them.</p>
        {!panelTakesSecrets && <p className="text-muted-foreground">This panel has no Modal token, so run the commands on a runner&apos;s machine. They ask for the value without showing it.</p>}
      </div>
      <ul aria-label="Secrets" className="divide-y rounded-lg border">
        {names.map((name) => (
          <Secret key={name} repo={row.repo} name={name} env={env.find((e) => e.name === name)} set={set.includes(name)} image={detail.image !== undefined} panelTakesSecrets={panelTakesSecrets} />
        ))}
      </ul>
    </Section>
  );
}

function Recipe({ row, recipe, detail }: { row: RepoSettingsRow; recipe: NonNullable<OnboardingDetail["recipe"]>; detail: OnboardingDetail }) {
  return (
    <Section title="Recipe">
      <p className="text-sm text-muted-foreground">
        <span className="font-mono text-xs">{RECIPE_PATH}</span> {detail.recipeSource === "committed" ? `on ${baseBranch(row)}` : "from the agent that set it up"}
        {detail.recipePr && (
          <>
            {", "}
            <a href={detail.recipePr} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 underline underline-offset-2 hover:text-foreground">
              pull request
              <ExternalLinkIcon className="size-3" />
            </a>
          </>
        )}
      </p>
      <ul aria-label="Recipe" className="divide-y rounded-lg border text-sm">
        {(recipe.system?.length ?? 0) > 0 && (
          <li className="p-3">
            System packages
            <p className="font-mono text-xs break-words text-muted-foreground">{recipe.system!.join(", ")}</p>
          </li>
        )}
        {recipe.setup.length > 0 && (
          <li className="p-3">
            Setup
            {recipe.setup.map((command, i) => (
              <p key={i} className="font-mono text-xs break-words text-muted-foreground">
                {command}
              </p>
            ))}
          </li>
        )}
        {CHECKS.filter((name) => recipe.checks[name]).map((name) => {
          const result = detail.checks?.find((c) => c.name === name);
          return (
            <li key={name} className="flex items-center gap-3 p-3">
              <div className="min-w-0 flex-1">
                <span className="capitalize">{name}</span>
                <p className="font-mono text-xs break-words text-muted-foreground">{recipe.checks[name]}</p>
              </div>
              {result && <span className={cn("max-w-1/2 text-xs", result.ok ? "text-success" : "text-warning")}>{result.ok ? "Passed" : (result.note ?? "Failed")}</span>}
            </li>
          );
        })}
      </ul>
    </Section>
  );
}

/** Where a repo's setup stands, its recipe and its image; an owner of its project also gets the secrets and Rebuild. */
export function RepositorySetup({ row, panelTakesSecrets }: { row: RepoSettingsRow; panelTakesSecrets: boolean }) {
  const detail = parseDetail(row.onboarding_detail);
  const { pending, run } = useTeamAction();
  const manage = useCanIn("manage", row.project_id);
  const work = useCanIn("work", row.project_id);
  const state = row.onboarding_state;
  const { recipe, image } = detail;
  const versions = image?.base.versions;

  return (
    <>
      <div className="flex flex-wrap items-center gap-3 rounded-lg border p-3 text-sm">
        <div className="min-w-0 flex-1 basis-48">
          {state ? <OnboardingBadge state={state} /> : <p className="font-medium">Not set up</p>}
          <p className={cn("mt-1 break-words", state === "failed" || state === "needs_input" ? "text-warning" : "text-muted-foreground")}>
            {state ? stateLine(state, detail) : "Its cloud jobs start from the base image and install everything themselves."}
          </p>
        </div>
        {work && (
          <Button variant="outline" size="sm" disabled={pending || Boolean(detail.run)} onClick={() => run(() => saying("Its setup starts.", retryOnboarding({ repo: row.repo })))}>
            {state ? "Run again" : "Set up"}
          </Button>
        )}
      </div>
      {detail.failure?.log && <pre className="max-h-48 shrink-0 overflow-auto rounded-md bg-muted p-2 font-mono text-xs whitespace-pre-wrap">{detail.failure.log}</pre>}
      {detail.summary && <p className="text-sm text-pretty">{detail.summary}</p>}
      {manage && <Secrets row={row} detail={detail} panelTakesSecrets={panelTakesSecrets} />}
      {recipe && <Recipe row={row} recipe={recipe} detail={detail} />}
      {recipe && (image || manage) && (
        <Section title="Image">
          {image && (
            <p className="text-sm text-muted-foreground">
              Built <ShortTime date={new Date(image.builtAt)} /> at <span className="font-mono text-xs">{image.commit.slice(0, 7)}</span>
              {versions && ` with ${IMAGE_COMPONENTS.filter((c) => versions[c]).map((c) => `${componentName(c)} ${versions[c]}`).join(", ")}`}
            </p>
          )}
          {manage && (
            <Button
              variant="outline"
              size="sm"
              className="self-start"
              disabled={pending || state === "needs_input" || detail.run?.kind === "agent"}
              onClick={() => run(() => saying("Its image will be built again.", rebuildRepositoryImage({ repo: row.repo })))}
            >
              Rebuild image
            </Button>
          )}
        </Section>
      )}
    </>
  );
}
