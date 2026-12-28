import "./test-guard";
import assert from "node:assert/strict";
import type { Harness } from "../lib/harness";
import type { EffectiveHarness } from "../lib/settings";

const { DEFINITION_PATH, definedHarness, definitionSection, parseDefinition, quietOf } = await import("../lib/repo-definition");
const { trustedEdits } = await import("../lib/trusted-checks");
const { GitHubError } = await import("../lib/github/app");
const { github } = await import("../lib/github/pulls");
const { overrideRuntime } = await import("../runner/overrides");
const { PanelError } = await import("../runner/api");
const { readDefinition } = await import("../runner/launch");

const FILE = `version: 1
harness: claudeAgent
model: claude-opus-5-6
instructions: |
  Use pnpm.
  Never edit src/gen.
stages:
  implementing:
    instructions: Add a changeset.
  verifying:
    quietMinutes: 90
  pr:
    instructions: Name the changeset.
`;
const parsed = (text: string) => {
  const result = parseDefinition(text);
  assert.ok(result.ok, JSON.stringify(result));
  return result.definition;
};
const refused = (text: string) => {
  const result = parseDefinition(text);
  assert.ok(!result.ok, `should be refused: ${text.slice(0, 80)}`);
  assert.ok(result.error.startsWith(DEFINITION_PATH), result.error);
  return result.error;
};

// --- what the file may say
const full = parsed(FILE);
assert.equal(full.instructions, "Use pnpm.\nNever edit src/gen.");
assert.equal(full.stages?.verifying?.quietMinutes, 90);
assert.deepEqual(parsed("version: 1\n"), { version: 1 }, "every other key is optional");
assert.match(refused("version: 1\nautonomy: auto\n"), /autonomy/, "a key the file doesn't own refuses it, by name");
assert.match(refused("version: 1\nstages:\n  merging:\n    instructions: Merge it.\n"), /stages: .*merging/, "a stage no agent works in");
assert.match(refused("version: 1\nstages:\n  pr:\n    quietMinutes: 30\n"), /stages\.pr: .*quietMinutes/, "pr has nothing to be quiet in");
for (const minutes of ["4", "241", "7.5", "soon"]) assert.match(refused(`version: 1\nstages:\n  triage:\n    quietMinutes: ${minutes}\n`), /stages\.triage\.quietMinutes/);
refused("version: 2\n");
refused("instructions: No version.\n");
refused("");
assert.match(refused("version: 1\ninstructions: [unclosed\n"), /not valid YAML/);
assert.match(refused(`version: 1\n# ${"x".repeat(20_000)}`), /longer than/);

// --- what the agent and the watchdog get of it
const section = definitionSection(full)!;
assert.ok(section.startsWith("## This repository's instructions\n"));
assert.ok(section.includes("Where they differ from it, follow the playbook."));
assert.ok(section.indexOf("Use pnpm.") < section.indexOf("### In stage implementing\n\nAdd a changeset."), "the whole run's first, then each stage's");
assert.ok(section.includes("### In stage pr\n\nName the changeset.") && !section.includes("### In stage verifying"), "only stages with instructions");
assert.equal(definitionSection(parsed("version: 1\nmodel: m\n")), null, "no instructions, no section");
assert.deepEqual(quietOf(full), { verifying: 90 });
assert.equal(quietOf(parsed("version: 1\n")), null);

// --- the harness it names
const harnesses = [
  { id: "claudeAgent", name: "Claude", enabled: true, models: [{ slug: "claude-sonnet-5-6", name: "Sonnet" }, { slug: "claude-opus-5-6", name: "Opus" }] },
  { id: "codex", name: "Codex", enabled: true, models: [{ slug: "gpt", name: "GPT" }] },
  { id: "off", name: "Off", enabled: false, models: [{ slug: "x", name: "X" }] },
] as unknown as Harness[];
const under = { provider: "codex", model: "gpt", from: "settings" } as unknown as EffectiveHarness;
const person = { ...under, from: "person" } as EffectiveHarness;
const pick = (text: string, on = under, from: Harness[] | null = harnesses) => definedHarness(parsed(`version: 1\n${text}`), on, from);
assert.deepEqual(definedHarness(full, under, harnesses), { harness: { provider: "claudeAgent", model: "claude-opus-5-6", from: "repo" } });
assert.deepEqual(definedHarness(full, person, harnesses), { harness: person }, "a person's own choice wins, with nothing to tell");
assert.deepEqual(pick("harness: claudeAgent\n").harness.model, "claude-sonnet-5-6", "a harness alone runs its first model");
assert.deepEqual(pick("model: gpt\n").harness, { provider: "codex", model: "gpt", from: "repo" }, "a model alone is of the harness the job would have had");
assert.deepEqual(pick("instructions: Hi.\n"), { harness: under });
for (const [text, from] of [["harness: off\n", harnesses], ["model: nope\n", harnesses], ["harness: claudeAgent\n", null]] as const) {
  const missed = pick(text, under, from as Harness[] | null);
  assert.equal(missed.harness, under, "one nobody reports leaves the job its harness");
  assert.match(missed.problem!, /no runner reports enabled, so it runs on gpt on codex/);
}

// --- a PR that edits it goes to a person
assert.match(trustedEdits({ files: [DEFINITION_PATH], required: null, baseScripts: null, headScripts: null } as unknown as Parameters<typeof trustedEdits>[0])[0]!, /\.factory\/factory\.yaml/);

// --- reading it from GitHub
const realFileAt = github.fileAt;
const realLog = overrideRuntime.log;
const logged: string[] = [];
overrideRuntime.log = (event) => void logged.push(event);
const asked: unknown[][] = [];
const answers = (answer: () => string | null) => {
  github.fileAt = async (...args) => {
    asked.push(args);
    return answer();
  };
};
try {
  answers(() => FILE);
  assert.deepEqual(await readDefinition("o/r", "develop"), { ok: true, definition: full });
  assert.deepEqual(asked, [["o/r", DEFINITION_PATH, "develop"]], "from the repo's base branch");
  answers(() => null);
  assert.deepEqual(await readDefinition("o/r", "main"), { definition: { version: 1 } }, "a repo without the file");
  answers(() => "version: 1\nautonomy: auto\n");
  const invalid = await readDefinition("o/r", "main");
  assert.ok("definition" in invalid && invalid.problem?.endsWith("The run goes on without the file."), JSON.stringify(invalid));
  assert.deepEqual(invalid.definition, { version: 1 }, "none of an invalid file counts");
  const failing = (error: Error) => {
    answers(() => {
      throw error;
    });
    return readDefinition("o/r", "main");
  };
  const timeout = new DOMException("The operation timed out.", "TimeoutError");
  const refusedConnection = Object.assign(new Error("Unable to connect"), { code: "ConnectionRefused" });
  for (const outage of [new GitHubError("bad gateway", 502), new GitHubError("slow down", 429), new GitHubError("API rate limit exceeded", 403), new PanelError("the panel answered 503", 503), timeout, refusedConnection]) {
    const unread = await failing(outage);
    assert.ok("unread" in unread && unread.unread.includes("could not read .factory/factory.yaml of o/r"), `${outage.message} waits: ${JSON.stringify(unread)}`);
  }
  assert.deepEqual(logged, [], "the pass logs what waits");
  // No contents permission, the App not on the repo (direct and through the panel), a bad login, no App here.
  const lasting = [new GitHubError("forbidden", 403), new GitHubError("Not Found", 404), new PanelError("The GitHub App can't reach o/r.", 409), new GitHubError("Bad credentials", 401), new Error("no GitHub App at app.json")];
  for (const error of lasting) assert.deepEqual(await failing(error), { definition: { version: 1 } }, `${error.message} must not hold the repo's jobs for good`);
  assert.deepEqual(logged, lasting.map(() => "definition:unreadable"), "each is in the runner's log");
} finally {
  github.fileAt = realFileAt;
  overrideRuntime.log = realLog;
}

console.log("repo definition regressions passed");
process.exit(0);
