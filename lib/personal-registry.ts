import type { PersonRepoRow, PersonSettingsRow, RepoSettingsRow } from "@/db/schema";

// Pure, so the Repositories page works out the same list the server's forms use; see lib/person-settings.ts.

export type PersonPrefs = { settings: PersonSettingsRow | null; repos: readonly PersonRepoRow[] };
export const NO_PREFS: PersonPrefs = { settings: null, repos: [] };

export type PersonalRepo = RepoSettingsRow & { hidden: boolean };

/**
 * The registry as one person's forms offer it: their own default in place of the factory's while it
 * is enabled, and what they hid marked. Hiding only shortens the list, so it refuses no task.
 */
export function personalRegistry(registry: readonly RepoSettingsRow[], prefs: PersonPrefs): PersonalRepo[] {
  const own = registry.find((r) => r.repo === prefs.settings?.default_repo && r.enabled);
  const preferred = own ?? registry.find((r) => r.is_default);
  return registry.map((r) => ({
    ...r,
    is_default: r.repo === preferred?.repo,
    hidden: r.repo !== preferred?.repo && (prefs.repos.find((p) => p.repo === r.repo)?.hidden ?? false),
  }));
}
