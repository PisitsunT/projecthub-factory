import type { PersonRepoRow, PersonSettingsRow, RepoSettingsRow } from "@/db/schema";

// Pure, so the Repositories page works out the same list the server's forms use; see lib/person-settings.ts.

export type PersonPrefs = { settings: PersonSettingsRow | null; repos: readonly PersonRepoRow[] };
export const NO_PREFS: PersonPrefs = { settings: null, repos: [] };

export type PersonalRepo = RepoSettingsRow & { hidden: boolean };

/**
 * The registry as one person's forms offer it: their own default in place of the factory's while it
 * is enabled, and what they hid marked. Hiding only shortens the list, so it refuses no task. In a
 * registry without the factory's default, because they aren't in its project, the only one is it.
 */
export function personalRegistry(registry: readonly RepoSettingsRow[], prefs: PersonPrefs): PersonalRepo[] {
  const enabled = registry.filter((r) => r.enabled);
  const own = enabled.find((r) => r.repo === prefs.settings?.default_repo);
  const preferred = own ?? registry.find((r) => r.is_default) ?? (enabled.length === 1 ? enabled[0] : undefined);
  return registry.map((r) => ({
    ...r,
    is_default: r.repo === preferred?.repo,
    hidden: r.repo !== preferred?.repo && (prefs.repos.find((p) => p.repo === r.repo)?.hidden ?? false),
  }));
}
