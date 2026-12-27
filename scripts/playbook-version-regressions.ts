import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { Summary } from "../lib/outcomes";

const { compare, MIN_BAD, MIN_FINISHED, MOVE_BY, standing } = await import("../lib/playbook-compare");
const { launchVersion, VERSION_LENGTH } = await import("../lib/playbook-version");
const { playbooksVersion } = await import("../lib/sandbox");
const { summarize } = await import("../lib/outcomes");

// --- the version a launch records
const files: Record<string, string> = { "factory.md": "factory v1", "onboarding.md": "onboarding v1", "kinds/bug.md": "bug v1\n", "kinds/feature.md": "feature v1" };
const read = (path: string) => files[path] ?? assert.fail(`read ${path}`);
const factory = playbooksVersion((file) => read(file));
const v1 = launchVersion(factory, "bug", read);
assert.match(v1, new RegExp(`^[0-9a-f]{${VERSION_LENGTH}}$`));
assert.equal(launchVersion(factory, "bug", read), v1, "the same playbooks read as the same version");
assert.equal(launchVersion(factory, "bug", (p) => (p === "kinds/bug.md" ? "bug v1" : read(p))), v1, "trailing whitespace is not a change, as the launch message trims it");
assert.notEqual(launchVersion(factory, "feature", read), v1, "another kind is another version");
assert.notEqual(launchVersion(factory, "bug", (p) => (p === "kinds/bug.md" ? "bug v2" : read(p))), v1, "an edit to the kind's playbook is another version");
assert.equal(launchVersion(factory, "bug", (p) => (p === "kinds/feature.md" ? "feature v2" : read(p))), v1, "an edit to another kind's playbook is not");
assert.notEqual(launchVersion(playbooksVersion((f) => (f === "factory.md" ? "factory v2" : read(f))), "bug", read), v1, "an edit to the factory playbook is another version");
assert.notEqual(launchVersion(undefined, "bug", read), v1, "an image that records no playbooks version is its own");
assert.equal(launchVersion(factory, null, () => assert.fail("no kind, no kind file")), launchVersion(factory, undefined, () => assert.fail("no kind, no kind file")), "no kind reads no file");
assert.equal(launchVersion(factory, null), launchVersion(factory, null), "no kind needs no checkout");
assert.equal(
  launchVersion("f", "bug", () => "x"),
  createHash("sha256").update("f\0bug\0x").digest("hex").slice(0, VERSION_LENGTH),
  "the recorded version is this hash; playbook-watch maps versions back to commits with it",
);

// --- comparing two versions
const summary = (merged: number, failed: number, reverted = 0): Summary =>
  summarize([
    ...Array.from({ length: merged }, () => ({ stage: "merged" as const, merge_decision: null })),
    ...Array.from({ length: failed }, () => ({ stage: "failed" as const, merge_decision: null })),
    ...Array.from({ length: reverted }, () => ({ stage: "merged" as const, merge_decision: { outcome: "merge", reasons: [], autonomy: "auto", evaluatedAt: "2026-12-01T00:00:00.000Z", headSha: "h", headSeenAt: null, stageEventId: null, merged: { sha: "m", method: "squash", at: "2026-12-01T00:00:00.000Z", base: "main", title: "t", commits: 1, via: "auto" }, watch: { state: "reverted", until: "2026-12-01T00:00:00.000Z", failed: [], revertPr: null, reason: null } } })),
  ].map((j) => ({ attempt: 1, kind: "bug", model: "m", claimed_at: new Date(), merge_assessment: null, playbook_version: null, cost: 0, ...j })) as never);

assert.deepEqual(standing(summary(7, 2, 1)), { finished: 10, bad: 3, badRate: 0.3 }, "failed and reverted are bad; open jobs are not finished");
assert.equal(standing(summary(0, 0)).badRate, null);
assert.equal(MIN_FINISHED, 10);
assert.equal(compare(summary(10, 0), summary(6, 4)).verdict, "worse", "0% to 40%");
assert.equal(compare(summary(10, 0), summary(6, 4)).reason, "0% failed or reverted before (0 of 10), 40% after (4 of 10).");
assert.equal(compare(summary(6, 4), summary(10, 0)).verdict, "better");
assert.equal(compare(summary(8, 2), summary(7, 3)).verdict, "same", "a 10 point move is not enough");
assert.equal(compare(summary(10, 0), summary(8, 2)).verdict, "same", "0% to 20% reaches the move, but two bad jobs are fewer than the least");
assert.equal(MIN_BAD, 3);
assert.equal(MOVE_BY, 0.2);
assert.equal(compare(summary(10, 0), summary(7, 3)).verdict, "worse", "0% to 30%, three bad jobs");
assert.equal(compare(summary(5, 4), summary(9, 0)).verdict, "not_enough_data", "nine finished jobs on a side is too few");
assert.equal(compare(summary(10, 0), summary(2, 2)).verdict, "not_enough_data", "so is four on the other");
assert.match(compare(summary(10, 0), summary(2, 2)).reason, /there are 10 before and 4 after/);
const reverts = compare(summary(10, 0), summary(6, 0, 4));
assert.equal(reverts.verdict, "worse", "a revert counts as bad as a failure");
assert.equal(reverts.after.bad, 4);

console.log("playbook version regressions passed");
