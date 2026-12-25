import "./test-guard";
import assert from "node:assert/strict";
import { boardColumns, cardBeside, columnOf, movedCards, parseShowEmpty, shownCards, TERMINAL_LIMIT } from "../components/panel/board-columns";
import { STAGES, type Stage } from "../lib/events";

const card = (id: string, stage: Stage, minute = 0) => ({ id, stage, stageAt: new Date(Date.UTC(2026, 0, 1, 0, minute)) });
const stagesOf = (columns: readonly { stage: Stage }[]) => columns.map((c) => c.stage);
const ids = (cards: readonly { id: string }[]) => cards.map((c) => c.id);
const unfailed = STAGES.filter((s) => s !== "failed");

const two = [card("a", "pr"), card("b", "triage")];
const hidden = boardColumns(two, false);
assert.deepEqual(stagesOf(hidden.columns), ["triage", "pr"], "empty stages are hidden, the rest keep the stage order");
assert.deepEqual(hidden.empty, unfailed.filter((s) => s !== "triage" && s !== "pr"), "the toggle reveals the stages with no card");
const revealed = boardColumns(two, true);
assert.deepEqual(stagesOf(revealed.columns), unfailed, "showing empty stages brings every column but an empty Failed");
assert.deepEqual(revealed.empty, hidden.empty, "the empty list doesn't depend on the toggle");

const none = boardColumns([], false);
assert.deepEqual(none.columns, [], "no card, no stage column");
assert.deepEqual(none.empty, unfailed, "an empty Failed is never one of the hidden stages");
for (const showEmpty of [false, true]) {
  const failed = boardColumns([card("f", "failed")], showEmpty);
  assert.ok(stagesOf(failed.columns).includes("failed"), "Failed with a card has a column");
  assert.ok(!failed.empty.includes("failed"));
}

const moved = boardColumns([card("a", "pr"), card("b", "verifying")], false);
assert.deepEqual(stagesOf(moved.columns), ["verifying", "pr"], "a job entering an empty stage brings its column up");

const input = [card("old", "merged", 1), card("p1", "pr", 1), card("new", "merged", 3), card("p2", "pr", 2), card("mid", "merged", 2), card("x", "failed", 1), card("y", "failed", 2)];
const before = ids(input);
const sorted = boardColumns(input, false);
const column = (stage: Stage) => sorted.columns.find((c) => c.stage === stage)!;
assert.deepEqual(ids(column("merged").cards), ["new", "mid", "old"], "Merged is newest first");
assert.deepEqual(ids(column("failed").cards), ["y", "x"], "Failed is newest first");
assert.deepEqual(ids(column("pr").cards), ["p1", "p2"], "other columns keep the incoming order");
assert.deepEqual(ids(input), before, "the input is not mutated");

/** A column of `n` cards, given oldest first. */
const full = (stage: Stage, n: number) => boardColumns(Array.from({ length: n }, (_, i) => card(`c${i}`, stage, i)), false).columns[0]!;
const closed: ReadonlySet<Stage> = new Set();

assert.equal(TERMINAL_LIMIT, 10);
for (const stage of ["merged", "failed"] as const) {
  const ten = shownCards(full(stage, 10), closed);
  assert.equal(ten.cards.length, 10);
  assert.equal(ten.hidden, 0, `${stage}: ten cards all show`);

  const eleven = shownCards(full(stage, 11), closed);
  assert.equal(eleven.hidden, 1, `${stage}: the eleventh is hidden`);
  assert.deepEqual(ids(eleven.cards), Array.from({ length: 10 }, (_, i) => `c${10 - i}`), `${stage}: the ten newest by stageAt show`);

  const all = shownCards(full(stage, 11), new Set([stage]));
  assert.equal(all.cards.length, 11, `${stage}: Show all shows every card`);
  assert.equal(all.hidden, 0);
}
for (const stage of STAGES.filter((s) => s !== "merged" && s !== "failed")) {
  assert.equal(shownCards(full(stage, 11), closed).cards.length, 11, `${stage} is never capped`);
}

assert.equal(parseShowEmpty("shown"), true);
for (const raw of ["hidden", undefined, "", "Shown", "true"]) assert.equal(parseShowEmpty(raw), false, `${JSON.stringify(raw)} hides empty stages`);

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

const stages = new Map<string, Stage>([["a", "triage"], ["b", "pr"], ["gone", "pr"]]);
assert.deepEqual(movedCards(stages, [card("a", "implementing"), card("b", "pr"), card("new", "merged")]), ["a"], "only a card seen before in another stage has moved");
assert.deepEqual(movedCards(new Map(), [card("a", "pr")]), [], "nothing has moved on first sight");

console.log("board columns: ok");
