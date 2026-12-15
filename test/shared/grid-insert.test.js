import { test } from "node:test";
import assert from "node:assert/strict";

import { insertAt, reorderSlots } from "../../shared/grid-insert.js";

// Both ends of the app place and reorder grid cards with these two functions, so the page's copy of
// the grid and the server's can't drift apart. The store's own tests cover the queue-shaped cases;
// these pin the pure contract the *page* relies on when it applies a job's reorder event to its own
// list — chiefly that the input is never mutated, because a page assigns the result over `state.clips`
// and a mutated input would mean two arrays pointing at the same cards.

const keyOf = (item) => item.key;
const list = (...keys) => keys.map((key) => ({ key }));

test("insertAt puts items behind the anchor when it's present", () => {
  const before = list("a", "b", "c");
  const after = insertAt(before, keyOf, list("x"), { at: "start", after: "a" });
  assert.deepEqual(after.map(keyOf), ["a", "x", "b", "c"]);
});

test("insertAt falls back to the end when the anchor is gone", () => {
  const after = insertAt(list("a", "b"), keyOf, list("x"), { at: "end", after: "gone" });
  assert.deepEqual(after.map(keyOf), ["a", "b", "x"]);
});

test("reorderSlots lays the named cards into the given order and leaves the rest alone", () => {
  const before = list("keep1", "a", "keep2", "b");
  const { list: after, moved } = reorderSlots(before, keyOf, ["a", "b"], ["b", "a"]);
  assert.equal(moved, 2);
  assert.deepEqual(after.map(keyOf), ["keep1", "b", "keep2", "a"]);
});

test("reorderSlots never mutates the list it was given", () => {
  const before = list("a", "b");
  const { list: after } = reorderSlots(before, keyOf, ["a", "b"], ["b", "a"]);
  assert.deepEqual(before.map(keyOf), ["a", "b"], "the caller's array is untouched");
  assert.deepEqual(after.map(keyOf), ["b", "a"]);
  assert.notEqual(after, before);
});

test("reorderSlots hands the same array back when nothing moved", () => {
  const before = list("a", "b");
  const { list: after, moved } = reorderSlots(before, keyOf, ["a", "b"], ["a", "b"]);
  assert.equal(moved, 0);
  assert.equal(after, before, "a no-op reorder is not a new array");
});

test("a reorder of one card, or of cards that aren't there, is a no-op", () => {
  const before = list("a", "b");
  assert.equal(reorderSlots(before, keyOf, ["a"], ["a"]).moved, 0);
  assert.equal(reorderSlots(before, keyOf, ["x", "y"], ["y", "x"]).moved, 0);
  assert.equal(reorderSlots(before, keyOf, ["a", "b"], []).moved, 0, "an empty order is not an order");
});

test("a card the order doesn't mention sorts to the front of the group rather than vanishing", () => {
  // The ordinary case: the caller named a card it contributed, but the order it was handed is shorter
  // than the grid. Dropping the card would be losing a tile.
  const { list: after } = reorderSlots(list("a", "b", "c"), keyOf, ["a", "b", "c"], ["c", "b"]);
  // a is unmentioned, so it takes rank 0 like c does, and the sort is stable: a and c keep their
  // relative order, and b (rank 1) lands last. Nothing is dropped.
  assert.deepEqual(after.map(keyOf), ["a", "c", "b"]);
});
