"use client";

import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { startTransition, useEffect, useMemo, useOptimistic } from "react";
import { Select, SelectGroup, SelectGroupLabel, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "@/components/ui/select";
import type { RepoSettingsRow } from "@/db/schema";
import { ALL_REPOS, projectFilter, REPO_FILTER_COOKIE } from "@/lib/repo-filter";
import { displayName, repoName } from "@/lib/repo-name";

/** A repo the filter offers: every registered one, and any other a loaded job ran in. */
export type RepoOption = { repo: string; name: string; project: string | null; jobs: number };

/** `work` is a row for each job counted, with the repo and the project it is in. */
export function repoOptions(
  registry: readonly Pick<RepoSettingsRow, "repo" | "display_name" | "project_id">[],
  work: readonly { repo: string; project: string | null }[],
): RepoOption[] {
  const count = (repo: string) => work.filter((w) => w.repo === repo).length;
  const registered = registry.map((r) => ({ repo: r.repo, name: displayName(r), project: r.project_id, jobs: count(r.repo) }));
  const others = [...new Map(work.map((w) => [w.repo, w])).values()]
    .filter((w) => !registry.some((r) => r.repo === w.repo))
    .map(({ repo, project }) => ({ repo, name: repoName(repo), project, jobs: count(repo) }));
  return [...registered, ...others].sort((a, b) => a.name.localeCompare(b.name));
}

/** Keeps the pick for the next page load; the page showing now doesn't change. */
export const rememberRepoFilter = (repo: string | null) => {
  document.cookie = `${REPO_FILTER_COOKIE}=${repo ?? ALL_REPOS}; path=/; max-age=${60 * 60 * 24 * 365}`;
};

/**
 * The repo or project the jobs page and the inbox show; null shows all. A pick is remembered in the cookie
 * and written to `?repo`, and the page stays mounted, so the live feeds stay subscribed. A repo
 * opened by link is remembered too, so links without `?repo`, such as a run's, keep showing it.
 */
export function useRepoFilter(current: string | null) {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const [repo, setOptimistic] = useOptimistic(current);
  useEffect(() => rememberRepoFilter(current), [current]);
  const pick = (next: string | null) => {
    rememberRepoFilter(next);
    const params = new URLSearchParams(searchParams);
    if (next) params.set("repo", next);
    else params.delete("repo");
    const query = params.toString();
    startTransition(() => {
      setOptimistic(next);
      router.replace(query ? `${pathname}?${query}` : pathname, { scroll: false });
    });
  };
  return [repo, pick] as const;
}

/** The short name a card or row shows for its repo; undefined while only one repo has jobs, so nothing shows. */
export function useRepoLabels(options: readonly RepoOption[]) {
  return useMemo(() => {
    const used = options.filter((o) => o.jobs > 0);
    return used.length > 1 ? new Map(used.map((o) => [o.repo, o.name])) : undefined;
  }, [options]);
}

export type ProjectName = { id: string; name: string };

type Item = { value: string; label: string; jobs: number };

const Option = ({ item }: { item: Item }) => (
  <SelectItem value={item.value}>
    <span className="flex w-full items-center justify-between gap-3">
      {item.label}
      <span className="text-xs text-muted-foreground tabular-nums">{item.jobs}</span>
    </span>
  </SelectItem>
);

/** What the filter offers: each project's repos under its name, with the whole project first when it has several. */
function filterGroups(options: readonly RepoOption[], projects: readonly ProjectName[]) {
  const sum = (of: readonly RepoOption[]) => of.reduce((n, o) => n + o.jobs, 0);
  const item = (o: RepoOption): Item => ({ value: o.repo, label: o.name, jobs: o.jobs });
  const known = new Set(projects.map((p) => p.id));
  const loose = options.filter((o) => o.project === null || !known.has(o.project));
  return [
    ...projects.map((p) => {
      const own = options.filter((o) => o.project === p.id);
      return { id: p.id, name: p.name, items: [...(own.length > 1 ? [{ value: projectFilter(p.id), label: `All of ${p.name}`, jobs: sum(own) }] : []), ...own.map(item)] };
    }),
    { id: "", name: "No project", items: loose.map(item) },
  ].filter((g) => g.items.length > 0);
}

/** The filter as it can be shown: one for a repo or project that isn't offered shows everything. */
export function offeredFilter(choice: string | null, options: readonly RepoOption[], projects: readonly ProjectName[]) {
  const offered = options.some((o) => o.repo === choice) || projects.some((p) => projectFilter(p.id) === choice && options.some((o) => o.project === p.id));
  return offered ? choice : null;
}

export function RepoSelect({
  options,
  projects,
  value,
  onChange,
}: {
  options: readonly RepoOption[];
  projects: readonly ProjectName[];
  value: string | null;
  onChange: (repo: string | null) => void;
}) {
  const groups = filterGroups(options, projects);
  const all: Item = { value: ALL_REPOS, label: "All projects", jobs: options.reduce((sum, o) => sum + o.jobs, 0) };
  // A project of one repo has no entry of its own, so a filter on it from a link reads as that repo.
  const alone = options.filter((o) => o.project !== null && projectFilter(o.project) === value);
  const shown = alone.length === 1 ? alone[0]!.repo : value;
  return (
    <Select items={[all, ...groups.flatMap((g) => g.items)]} value={shown ?? ALL_REPOS} onValueChange={(next) => next !== null && onChange(next === ALL_REPOS ? null : next)}>
      <SelectTrigger size="sm" aria-label="Project or repository" className="w-auto max-w-48 shrink-0">
        <SelectValue />
      </SelectTrigger>
      <SelectPopup>
        <Option item={all} />
        {groups.map((g) => (
          <SelectGroup key={g.id}>
            <SelectGroupLabel>{g.name}</SelectGroupLabel>
            {g.items.map((item) => (
              <Option key={item.value} item={item} />
            ))}
          </SelectGroup>
        ))}
      </SelectPopup>
    </Select>
  );
}
