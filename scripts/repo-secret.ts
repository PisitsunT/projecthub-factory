import { commandText, loadEnvFiles, RUNNER_ROOT } from "../lib/release";
import { readSecret } from "./read-secret";

// Saves one env value a repo's setup recipe names into the repo's Modal secret, from the runner
// Mac's Modal login (~/.modal.toml), and records the name (never the value) on the registry row.
//   bun scripts/repo-secret.ts owner/name NAME        prompts for the value without echoing it
//   printf %s "$VALUE" | bun scripts/repo-secret.ts owner/name NAME
//   bun scripts/repo-secret.ts owner/name NAME --remove   takes it out of Modal again
// The value goes from stdin to Modal and nowhere else: not to the panel, a log or the terminal.

process.chdir(RUNNER_ROOT);
loadEnvFiles();

const { modalSecretName, parseDetail } = await import("../lib/onboarding");
const { modalSecretStore } = await import("../lib/modal-secrets");
const { api } = await import("../runner/api");

const [repo, name, flag] = process.argv.slice(2);
if (!repo || !name || !/^[^/\s]+\/[^/\s]+$/.test(repo) || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || (flag !== undefined && flag !== "--remove")) {
  console.error(`Usage: ${commandText("repo-secret", "repo-secret.ts")} owner/name ENV_NAME [--remove]`);
  process.exit(2);
}

const row = (await api("repos.read")).find((r) => r.repo === repo);
if (!row) {
  console.error(`${repo} is not a registered repository.`);
  process.exit(1);
}
const detail = parseDetail(row.onboarding_detail);
const secret = modalSecretName(repo);
if (flag === "--remove") {
  if (!detail.secretsSet?.includes(name)) {
    console.error(`${repo} has no secret ${name}.`);
    process.exit(1);
  }
  await modalSecretStore().remove(secret, [name]);
  await api("repos.secretsUnset", { repo, names: [name] });
  console.log(`${name} is removed from the Modal secret ${secret}. If it leaked, change it where it came from too.`);
  process.exit(0);
}
const env = detail.recipe?.env ?? [];
if (!env.some((e) => e.name === name)) {
  console.error(`${repo}'s recipe names no env var ${name}${env.length > 0 ? `; it names ${env.map((e) => e.name).join(", ")}` : ""}.`);
  process.exit(1);
}

const value = await readSecret(`Value for ${name}`);
if (value === "") {
  console.error("No value given; nothing saved.");
  process.exit(1);
}
await modalSecretStore().upsert(secret, { [name]: value });
await api("repos.secretsSet", { repo, names: [name] });
console.log(`${name} is set in the Modal secret ${secret}.`);
process.exit(0);
