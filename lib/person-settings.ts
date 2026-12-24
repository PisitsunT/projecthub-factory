import { inArray } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { z } from "zod";
import type * as schema from "@/db/schema";
import { personRepos, personSettings, type RepoSettingsRow } from "@/db/schema";
import { can, type SessionUser } from "@/lib/auth/owner";
import { REFUSED } from "@/lib/auth/roles";
import { executionSchema } from "@/lib/execution";
import type { Harness } from "@/lib/harness";
import { personalRegistry, type PersonPrefs } from "@/lib/personal-registry";
import { REPO_NAME } from "@/lib/repo-name";
import { withRepoDefaults, type LaunchDefaults, type Registry } from "@/lib/repositories";
import type { HarnessChoice, SettingsOutcome } from "@/lib/settings";

// What each person sets for their own jobs: the harness and the place they start on, the repository
// their new tasks go to, and which repositories their forms offer. It sits between a ticket's labels
// and what the owner set for the repository and the factory. Nothing here touches the rules of a
// repository, such as who may merge, its base branch or whether it is enabled: those are the owner's.

type Db = NodePgDatabase<typeof schema>;

export async function readPrefsOf(db: Pick<Db, "select">, emails: readonly string[]): Promise<Map<string, PersonPrefs>> {
  const wanted = [...new Set(emails)];
  if (wanted.length === 0) return new Map();
  const [rows, repos] = await Promise.all([
    db.select().from(personSettings).where(inArray(personSettings.email, wanted)),
    db.select().from(personRepos).where(inArray(personRepos.email, wanted)),
  ]);
  return new Map(wanted.map((email) => [email, { settings: rows.find((r) => r.email === email) ?? null, repos: repos.filter((r) => r.email === email) }]));
}

export const readPrefs = async (db: Pick<Db, "select">, email: string) => (await readPrefsOf(db, [email])).get(email)!;

/** The harness a person chose for a repo or for all their jobs; one no runner reports enabled is a problem and what is under it applies. */
function ownHarness(prefs: PersonPrefs, repo: string | undefined, harnesses: readonly Harness[] | null): { choice: HarnessChoice | null; problems: string[] } {
  const problems: string[] = [];
  const all = prefs.settings?.provider && prefs.settings.model ? { provider: prefs.settings.provider, model: prefs.settings.model } : null;
  const reported = (provider: string) => harnesses?.find((h) => h.id === provider && h.enabled);
  const forRepo = prefs.repos.find((r) => r.repo === repo)?.provider;
  if (forRepo && forRepo !== all?.provider) {
    const model = reported(forRepo)?.models[0]?.slug;
    if (model) return { choice: { provider: forRepo, model }, problems };
    problems.push(`${prefs.repos[0]!.email} chose harness ${forRepo} for ${repo}, which no runner reports enabled with a model.`);
  }
  if (!all) return { choice: null, problems };
  if (harnesses && !reported(all.provider)) {
    problems.push(`${prefs.settings!.email} chose harness ${all.provider}, which no runner reports enabled.`);
    return { choice: null, problems };
  }
  return { choice: all, problems };
}

/** What a job starts on before its ticket's labels: its person's choices, then the repo's defaults, then the factory's settings. */
export function launchDefaults(settings: LaunchDefaults, repo: RepoSettingsRow | undefined, prefs: PersonPrefs, harnesses: readonly Harness[] | null) {
  const own = ownHarness(prefs, repo?.repo, harnesses);
  // A repo default the person's own choice replaces has no problem worth telling.
  const under = withRepoDefaults(settings, repo && own.choice ? { ...repo, provider: null } : repo, harnesses);
  const execution = prefs.repos.find((r) => r.repo === repo?.repo)?.execution ?? prefs.settings?.execution ?? under.defaults.execution;
  const harness = own.choice ? ({ ...own.choice, from: "person" } as const) : under.defaults.harness;
  return { defaults: { harness, execution } satisfies LaunchDefaults, problems: [...own.problems, ...under.problems] };
}

export type PersonSettingsDeps = {
  db: Db;
  user: () => Promise<SessionUser | null | undefined>;
  registry: () => Promise<Registry>;
  /** What the machines this person can use report; null when none has reported yet. */
  harnesses: (user: SessionUser) => Promise<Harness[] | null>;
  now?: () => Date;
};

export const personSettingsInputSchema = z
  .object({
    /** Null on each leaves it to the factory. */
    provider: z.string().trim().min(1).nullable(),
    model: z.string().trim().min(1).nullable(),
    execution: executionSchema.nullable(),
  })
  .refine((v) => (v.provider === null) === (v.model === null), "Pick a harness and a model, or leave both to the factory.");
export type PersonSettingsInput = z.input<typeof personSettingsInputSchema>;

export const personRepoInputSchema = z.object({
  repo: z.string().regex(REPO_NAME, "Name the repo as owner/name."),
  hidden: z.boolean(),
  provider: z.string().trim().min(1).nullable(),
  execution: executionSchema.nullable(),
});
export type PersonRepoInput = z.input<typeof personRepoInputSchema>;

/** Null goes back to the factory's default. */
export const personDefaultInputSchema = z.object({ repo: z.string().regex(REPO_NAME, "Name the repo as owner/name.").nullable() });
export type PersonDefaultInput = z.input<typeof personDefaultInputSchema>;

const invalid = (message: string | undefined): SettingsOutcome => ({ ok: false, status: 400, message: message ?? "The settings are not valid." });
const at = (deps: PersonSettingsDeps) => (deps.now ?? (() => new Date()))();

/** Everyone changes only their own row: whose it is comes from the session, never from the input. */
async function worker(deps: PersonSettingsDeps) {
  const user = await deps.user();
  return can(user, "work") ? user! : null;
}
const refused: SettingsOutcome = { ok: false, status: 403, message: REFUSED.work };

async function saved(write: () => Promise<unknown>): Promise<SettingsOutcome> {
  try {
    await write();
    return { ok: true };
  } catch (error) {
    return { ok: false, status: 502, message: `Could not save your settings: ${error instanceof Error ? error.message : String(error)}` };
  }
}

export async function savePersonSettings(deps: PersonSettingsDeps, input: unknown): Promise<SettingsOutcome> {
  const user = await worker(deps);
  if (!user) return refused;
  const parsed = personSettingsInputSchema.safeParse(input);
  if (!parsed.success) return invalid(parsed.error.issues[0]?.message);
  const { provider, model, execution } = parsed.data;
  const { settings: before } = await readPrefs(deps.db, user.email);
  // Only a changed choice is checked: one kept from before may be on a machine that is off now.
  if (provider && (provider !== before?.provider || model !== before.model)) {
    const harnesses = await deps.harnesses(user);
    if (harnesses) {
      const harness = harnesses.find((h) => h.id === provider && h.enabled);
      if (!harness) return invalid(`No machine you can use reports an enabled harness ${provider}.`);
      if (!harness.models.some((m) => m.slug === model)) return invalid(`${harness.name} has no model ${model}.`);
    }
  }
  const change = { provider, model, execution, updated_at: at(deps) };
  return saved(() => deps.db.insert(personSettings).values({ email: user.email, ...change }).onConflictDoUpdate({ target: personSettings.email, set: change }));
}

export async function savePersonRepo(deps: PersonSettingsDeps, input: unknown): Promise<SettingsOutcome> {
  const user = await worker(deps);
  if (!user) return refused;
  const parsed = personRepoInputSchema.safeParse(input);
  if (!parsed.success) return invalid(parsed.error.issues[0]?.message);
  const { repo, hidden, provider, execution } = parsed.data;
  const [registry, prefs] = await Promise.all([deps.registry(), readPrefs(deps.db, user.email)]);
  const row = personalRegistry(registry, prefs).find((r) => r.repo === repo);
  if (!row) return invalid(`${repo} is not a registered repository.`);
  if (hidden && row.is_default) return invalid(`Your new tasks go to ${repo}. Pick another default before you hide it.`);
  if (provider && provider !== prefs.repos.find((r) => r.repo === repo)?.provider) {
    const harnesses = await deps.harnesses(user);
    if (harnesses && !harnesses.some((h) => h.id === provider && h.enabled)) return invalid(`No machine you can use reports an enabled harness ${provider}.`);
  }
  const change = { hidden, provider, execution, updated_at: at(deps) };
  return saved(() => deps.db.insert(personRepos).values({ email: user.email, repo, ...change }).onConflictDoUpdate({ target: [personRepos.email, personRepos.repo], set: change }));
}

/** Where this person's new tasks go when they name no repository. */
export async function savePersonDefault(deps: PersonSettingsDeps, input: unknown): Promise<SettingsOutcome> {
  const user = await worker(deps);
  if (!user) return refused;
  const parsed = personDefaultInputSchema.safeParse(input);
  if (!parsed.success) return invalid(parsed.error.issues[0]?.message);
  const { repo } = parsed.data;
  if (repo) {
    const row = (await deps.registry()).find((r) => r.repo === repo);
    if (!row) return invalid(`${repo} is not a registered repository.`);
    if (!row.enabled) return invalid(`${repo} is disabled, so no task can go to it.`);
  }
  const change = { default_repo: repo, updated_at: at(deps) };
  return saved(() => deps.db.insert(personSettings).values({ email: user.email, ...change }).onConflictDoUpdate({ target: personSettings.email, set: change }));
}
