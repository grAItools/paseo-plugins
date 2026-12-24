import assert from "node:assert/strict";
import test from "node:test";
import { describePick, isPicked, pick, pickedOf, rangeOf } from "./commit-range.ts";

const id = (digit: string) => digit.repeat(40);
/** Newest first, as the server lists them: d, c, b, each the parent of the one before. */
const COMMITS = [["d", "c"], ["c", "b"], ["b", "a"]].map(([commit, parent]) => ({
  commit: id(commit!),
  parent: id(parent!),
  subject: commit!,
  date: "2026-12-24T12:00:00+01:00",
}));

test("one press on the second commit shows the last two and the uncommitted changes", () => {
  const picked = pick(null, 1);
  assert.deepEqual(rangeOf(COMMITS, picked), { base: id("b"), head: null });
  assert.deepEqual([0, 1, 2].map((index) => isPicked(picked, index)), [true, true, false]);
  assert.equal(describePick(COMMITS, picked), "The last 2 commits and the uncommitted changes");
});

test("a second press ends the range: on the same commit, or on a newer one", () => {
  const one = pick(pick(null, 1), 1);
  assert.deepEqual(rangeOf(COMMITS, one), { base: id("b"), head: id("c") });
  assert.equal(describePick(COMMITS, one), "Only commit ccccccc, read-only");
  const two = pick(pick(null, 2), 1);
  assert.deepEqual(rangeOf(COMMITS, two), { base: id("a"), head: id("c") });
  assert.deepEqual([0, 1, 2].map((index) => isPicked(two, index)), [false, true, true]);
  assert.equal(describePick(COMMITS, two), "2 commits, bbbbbbb to ccccccc, read-only");
});

test("a press on an older commit moves the start, and one on an ended range starts anew", () => {
  assert.deepEqual(pick(pick(null, 0), 2), { from: 2, to: null });
  assert.deepEqual(pick({ from: 2, to: 1 }, 0), { from: 0, to: null });
});

test("the picker opens on the shown range, unless the branch no longer has it", () => {
  for (const picked of [{ from: 1, to: null }, { from: 2, to: 0 }]) {
    assert.deepEqual(pickedOf(COMMITS, rangeOf(COMMITS, picked)), picked);
  }
  for (const range of [null, { base: "HEAD" as const, head: null }, { base: id("e"), head: null }, { base: id("a"), head: id("e") }]) {
    assert.equal(pickedOf(COMMITS, range), null);
  }
});
