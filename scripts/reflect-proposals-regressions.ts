import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";

const { checkReport, packetKeys, pathRefusal, proposalsIn, taskDraft } = await import("../lib/reflect-proposals");
const { isProtectedPath, PROTECTED_PATHS } = await import("../lib/protected-paths");
const { trustedEdits } = await import("../lib/trusted-checks");
const { missingToStart } = await import("../lib/task-kinds");

const root = resolve(import.meta.dirname, "..");
const keys = new Set(["TASK-10", "TASK-12", "TASK-14"]);
const good = {
  title: "Send a vague issue to waiting",
  jobs: ["TASK-10", "TASK-12"],
  files: ["playbooks/factory.md"],
  cause: "Both jobs built a guess: \"the issue never said what done looks like\".",
  change: "**After** \"Test for ambiguity before any code.\" add: a Done when line that names no observable result is ambiguous.",
  verify: "failed drops; TASK-12 would have gone to waiting.",
  confidence: "high",
};
const report = (...proposals: unknown[]) => `# Report\n\nText.\n\n\`\`\`reflect-proposals\n${JSON.stringify(proposals, null, 2)}\n\`\`\`\n`;

// --- finding the block
assert.deepEqual(proposalsIn(report()), { proposals: [] });
assert.ok("error" in proposalsIn("# No block here"), "a report without the block is an error, not an empty list");
assert.ok("error" in proposalsIn(`${report(good)}\n${report(good)}`), "two blocks are ambiguous");
assert.ok("error" in proposalsIn("```reflect-proposals\n{not json\n```"));
assert.ok("error" in proposalsIn("```reflect-proposals\n{\"a\": 1}\n```"), "an object is not a list");
assert.deepEqual(packetKeys("## Jobs\n\n### TASK-10: Runner\n\ntext\n\n### FAC-2: Other thing\n"), new Set(["TASK-10", "FAC-2"]));

// --- what is accepted and refused
const checked = (...proposals: unknown[]) => {
  const c = checkReport(report(...proposals), keys);
  assert.ok(!("error" in c));
  return c as Exclude<typeof c, { error: string }>;
};
assert.equal(checked(good).accepted.length, 1);
assert.deepEqual(checked(good).accepted[0]!.jobs, ["TASK-10", "TASK-12"]);
assert.equal(checked().accepted.length + checked().rejected.length, 0);

const reasonsFor = (over: object) => checked({ ...good, ...over }).rejected[0]?.reasons.join(" | ") ?? "";
assert.match(reasonsFor({ jobs: ["TASK-10"] }), /Only 1 job behind it; it needs 2/);
assert.match(reasonsFor({ jobs: ["TASK-10", "TASK-10"] }), /Only 1 job behind it/, "one job named twice is still one");
assert.match(reasonsFor({ jobs: ["TASK-10", "TASK-99"] }), /TASK-99 is not in the packet/);
assert.match(reasonsFor({ confidence: "low" }), /Confidence is low/);
assert.match(reasonsFor({ files: ["hooks/verify.ts"] }), /holds the agents to account/);
assert.match(reasonsFor({ files: ["playbooks/factory.md", "./lib/merge-decision.ts"] }), /lib\/merge-decision\.ts holds the agents to account/, "a leading ./ does not hide it");
assert.match(reasonsFor({ files: ["hooks\\verify.ts"] }), /holds the agents to account/, "a Windows path does not hide it");
assert.match(reasonsFor({ files: ["lib/reflect-proposals.ts"] }), /holds the agents to account/, "the checker is protected too");
assert.match(reasonsFor({ files: ["package.json"] }), /sets what the checks run/);
assert.match(reasonsFor({ files: [".github/workflows/ci.yml"] }), /sets what the checks run/);
assert.match(reasonsFor({ files: ["drizzle/0054_x.sql"] }), /sets what the checks run/);
assert.match(reasonsFor({ files: ["../outside.md"] }), /not a path inside the repository/);
assert.match(reasonsFor({ files: ["C:\\Windows\\x"] }), /not a path inside the repository/);
assert.match(reasonsFor({ title: "short" }), /title/, "a title under 8 characters");
assert.match(reasonsFor({ confidence: "certain" }), /confidence/);
assert.equal(checked(good, { ...good, title: "SEND A VAGUE ISSUE TO WAITING" }).rejected[0]?.reasons[0], "Another proposal has the same title.");
assert.equal(checked(good, { ...good, title: "A second, different proposal", jobs: ["TASK-12", "TASK-14"] }).accepted.length, 2);
assert.equal(checked(null, good).accepted.length, 1, "a malformed entry is refused without hiding the good ones");
assert.equal(checked(null).rejected[0]?.title, "Proposal 1");
assert.equal(pathRefusal("playbooks/kinds/bug.md"), null);
assert.equal(pathRefusal("scripts/outcomes-regressions.ts"), null);

// --- the task made from a proposal
const draft = taskDraft(checked(good).accepted[0]!);
assert.equal(draft.title, "Factory: Send a vague issue to waiting");
assert.equal(draft.kind, "chore");
assert.deepEqual(missingToStart({ description: draft.description, kind: draft.kind, done_when: draft.doneWhen }), [], "it says enough for the factory to start it");
assert.ok(draft.description.includes("TASK-10, TASK-12"));
assert.ok(draft.description.includes("`playbooks/factory.md`"));
for (const path of PROTECTED_PATHS) assert.ok(draft.description.includes(`\`${path}\``), `the task tells the run ${path} is off limits`);
assert.ok(draft.doneWhen.includes("fails without the change and passes with it"));
assert.ok(taskDraft({ ...checked(good).accepted[0]!, title: "x".repeat(120) }).title.length <= 200);

// --- a PR that edits a protected file is handed over
for (const path of PROTECTED_PATHS) assert.ok(existsSync(join(root, path)), `${path} is protected but no longer exists`);
const edits = (files: string[]) => trustedEdits({ files, required: null, base: null, head: null });
assert.deepEqual(edits(["playbooks/factory.md", "lib/outcomes.ts"]), []);
assert.equal(edits(["hooks/verify.ts"]).length, 1);
assert.match(edits(["hooks/verify.ts"])[0]!, /hold the factory's agents to account \(hooks\/verify\.ts\)/);
assert.match(edits(["a.ts", "hooks/budget.ts", "hooks/secrets.ts", "runner/verify.ts", "lib/evidence.ts"])[0]!, /and 1 more\)/);
assert.ok(isProtectedPath("lib/trusted-checks.ts"), "the file that hands over is itself protected");

console.log("reflect proposals regressions passed");
