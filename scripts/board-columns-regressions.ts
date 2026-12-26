import "./test-guard";
import assert from "node:assert/strict";
import { cardBeside, columnOf, DONE_LIMIT, firstGroup, groupCards, groupOf, movedCards, placeOf, shownCards } from "../components/panel/board-columns";
import { isMine, matches } from "../components/panel/job-view";
import { STAGES, type Stage } from "../lib/events";
import type { JobId } from "../lib/sources/shapes";

type Over = { minute?: number; rank?: number; claimed?: boolean; run?: string };
const card = (id: string, stage: Stage, { minute = 0, rank, claimed = true, run = "active" }: Over = {}) => ({
  id,
  stage,
  stageAt: new Date(Date.UTC(2026, 0, 1, 0, minute)),
  jobId: claimed ? (`board:${id}` as JobId) : null,
  latest: { status: run },
  needs: rank === undefined ? null : { why: "Asked", rank },
});
const ids = (cards: readonly { id: string }[]) => cards.map((c) => c.id);

for (const stage of STAGES) {
  assert.equal(groupOf(card("a", stage)), stage === "merged" || stage === "failed" ? "done" : "working", `${stage} that waits on nobody`);
  assert.equal(groupOf(card("a", stage, { rank: 0 })), "needs", `${stage} the inbox lists`);
}
assert.equal(groupOf(card("r", "pr", { claimed: false })), "working", "an unclaimed run that is going");
assert.equal(groupOf(card("r", "pr", { claimed: false, run: "ended" })), "done", "an unclaimed run that ended is finished at any stage");
assert.equal(groupOf(card("j", "implementing", { run: "ended" })), "working", "a claimed job isn't finished because its run ended");
assert.equal(groupOf({ ...card("j", "queued"), latest: null }), "working", "a claimed job with no run yet");

const input = [
  card("old", "merged", { minute: 1 }),
  card("triage", "triage"),
  card("second", "waiting", { rank: 4 }),
  card("pr1", "pr"),
  card("new", "failed", { minute: 3 }),
  card("first", "failed", { rank: 2 }),
  card("pr2", "pr"),
  card("mid", "merged", { minute: 2 }),
];
const before = ids(input);
const groups = groupCards(input);
assert.deepEqual(ids(groups.working), ["pr1", "pr2", "triage"], "the furthest along first, else the incoming order");
assert.deepEqual(ids(groups.needs), ["first", "second"], "the inbox's order");
assert.deepEqual(ids(groups.done), ["new", "mid", "old"], "Finished is newest first, merged and failed together");
assert.deepEqual(ids(input), before, "the input is not mutated");

assert.equal(DONE_LIMIT, 10);
const many = (n: number) => Array.from({ length: n }, (_, i) => `c${i}`);
assert.deepEqual(shownCards(many(10), false), { cards: many(10), hidden: 0 }, "ten cards all show");
assert.deepEqual(shownCards(many(11), false), { cards: many(10), hidden: 1 }, "the eleventh is hidden");
assert.deepEqual(shownCards(many(11), true), { cards: many(11), hidden: 0 }, "Show all shows every card");

const none = { backlog: 0, working: 0, needs: 0, done: 0 };
assert.equal(firstGroup({ backlog: 1, working: 1, needs: 1, done: 1 }), "needs", "a narrow board opens on what waits on the viewer");
assert.equal(firstGroup({ ...none, backlog: 1, working: 1 }), "working");
assert.equal(firstGroup({ ...none, backlog: 1, done: 5 }), "backlog");
assert.equal(firstGroup({ ...none, done: 5 }), "done");
assert.equal(firstGroup(none), "backlog");

const walk = [["a1", "a2", "a3"], [], ["c1"], ["d1", "d2"]];
assert.equal(cardBeside(walk, "c1", 1), "d1", "L lands on the same row");
assert.equal(cardBeside(walk, "d2", -1), "c1", "a shorter column takes its last row");
assert.equal(cardBeside(walk, "a3", 1), "c1", "an empty column is skipped going right");
assert.equal(cardBeside(walk, "c1", -1), "a1", "an empty column is skipped going left");
assert.equal(cardBeside(walk, "a2", -1), null, "nothing left of the first column");
assert.equal(cardBeside(walk, "d1", 1), null, "nothing right of the last column");
assert.equal(cardBeside([["a1"], []], "a1", 1), null, "only empty columns that way is the edge");
for (const active of [null, "gone"]) {
  for (const by of [1, -1] as const) assert.equal(cardBeside([[], ["b1", "b2"], ["c1"]], active, by), "b1", "with no card to start from, the first one");
}
assert.equal(cardBeside([[], []], null, 1), null);
assert.equal(cardBeside([], "a1", -1), null);

assert.deepEqual(columnOf(walk, "d2"), ["d1", "d2"], "J and K stay in the card's column");
assert.deepEqual(columnOf([[], ["b1"], ["c1"]], null), ["b1"], "with no card, the first column that has one");
assert.deepEqual(columnOf(walk, "gone"), walk[0]);
assert.deepEqual(columnOf([[], []], null), []);

const places = new Map([card("a", "triage"), card("b", "pr"), card("c", "pr"), card("gone", "pr")].map((c) => [c.id, placeOf(c)]));
assert.deepEqual(
  movedCards(places, [card("a", "implementing"), card("b", "pr"), card("c", "pr", { rank: 0 }), card("new", "merged")]),
  ["a", "c"],
  "a card seen before has moved with its stage, or when its pull request is handed over",
);
assert.deepEqual(movedCards(new Map(), [card("a", "pr")]), [], "nothing has moved on first sight");

const ME = "me@example.com";
assert.ok(isMine(ME, { person: ME, createdBy: "ann@example.com" }), "assigned to me");
assert.ok(isMine(ME, { person: null, createdBy: ME }), "mine while nobody has it");
assert.ok(!isMine(ME, { person: "ann@example.com", createdBy: ME }), "handed to someone else");
assert.ok(!isMine(ME, { person: null, createdBy: "github:someone" }) && !isMine(ME, { person: null, createdBy: null }));

const job = { title: "Fix the Login loop", key: "PF-12", pr: 58 };
for (const found of ["", "  ", "login", "pf-12", "#58", "58", " Login "]) assert.ok(matches(found, job), `"${found}" finds it`);
for (const missed of ["logout", "#5 8", "null"]) assert.ok(!matches(missed, { title: "Fix the Login loop", key: null, pr: null }), `"${missed}" doesn't`);

console.log("board columns: ok");
