import { existsSync } from "node:fs";
import { join } from "node:path";
import { readSecret } from "./read-secret";

// Saves one env value a repo's setup recipe names into the repo's Modal secret, from the runner
// Mac's Modal login (~/.modal.toml), and records the name (never the value) on the registry row.
//   bun scripts/repo-secret.ts owner/name NAME        prompts for the value without echoing it
//   printf %s "$VALUE" | bun scripts/repo-secret.ts owner/name NAME
// The value goes from stdin to Modal and nowhere else: not to the panel, a log or the terminal.

process.chdir(join(import.meta.dirname, ".."));
if (existsSync(".env.local")) process.loadEnvFile(".env.local");

const { modalSecretName, parseDetail } = await import("../lib/onboarding");
const { modalSecretStore } = await import("../lib/modal-secrets");
const { api } = await import("../runner/api");

const [repo, name] = process.argv.slice(2);
if (!repo || !name || !/^[^/\s]+\/[^/\s]+$/.test(repo) || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
  console.error("Usage: bun scripts/repo-secret.ts owner/name ENV_NAME");
  process.exit(2);
}

const row = (await api("repos.read")).find((r) => r.repo === repo);
if (!row) {
  console.error(`${repo} is not a registered repository.`);
  process.exit(1);
}
const env = parseDetail(row.onboarding_detail).recipe?.env ?? [];
if (!env.some((e) => e.name === name)) {
  console.error(`${repo}'s recipe names no env var ${name}${env.length > 0 ? `; it names ${env.map((e) => e.name).join(", ")}` : ""}.`);
  process.exit(1);
}

const value = await readSecret(`Value for ${name}`);
if (value === "") {
  console.error("No value given; nothing saved.");
  process.exit(1);
}
const secret = modalSecretName(repo);
await modalSecretStore().upsert(secret, { [name]: value });
await api("repos.secretsSet", { repo, names: [name] });
console.log(`${name} is set in the Modal secret ${secret}.`);
process.exit(0);
