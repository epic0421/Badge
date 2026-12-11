import { test } from "node:test";
import assert from "node:assert/strict";

import { createStore } from "../../public/js/lib/store.js";

// The store exists to replace ~20 hand-threaded `sync*` callbacks with one place to read page-wide
// flags from. Two properties make that safe, and both are easy to get wrong by hand, so they're
// pinned here: a subscriber must see the current value immediately (otherwise the first paint after
// boot is wrong), and `set` must stay quiet when nothing changed (otherwise every step of a fetch
// repaints the controls for no reason).

test("a new subscriber sees the current value straight away", () => {
  const store = createStore({ saving: true });
  const seen = [];
  store.subscribe((s) => seen.push(s.saving));
  assert.deepEqual(seen, [true], "subscribe must replay the current state, not wait for a change");
});

test("set notifies only when a value actually changed", () => {
  const store = createStore({ fetching: false, sizing: false });
  let notified = 0;
  store.subscribe(() => notified++);
  assert.equal(notified, 1, "the initial replay");

  store.set({ fetching: false });
  assert.equal(notified, 1, "writing the same value must not notify");

  store.set({ fetching: true });
  assert.equal(notified, 2, "a real change notifies once");

  store.set({ fetching: true, sizing: true });
  assert.equal(notified, 3, "a patch with one real change notifies once, not once per key");
});

test("a patch merges rather than replaces, and all() reads every flag at once", () => {
  const store = createStore({ fetching: false, saving: false, linksFrozen: false });
  store.set({ saving: true });
  assert.deepEqual(store.all(), { fetching: false, saving: true, linksFrozen: false });
  assert.equal(store.get("saving"), true);
  assert.equal(store.get("linksFrozen"), false);
});

test("every subscriber sees the same snapshot, and unsubscribe stops the calls", () => {
  const store = createStore({ fetching: false });
  const a = [];
  const b = [];
  const stopB = store.subscribe((s) => b.push(s.fetching));
  store.subscribe((s) => a.push(s.fetching));

  store.set({ fetching: true });
  assert.deepEqual(a, [false, true]);
  assert.deepEqual(b, [false, true], "both subscribers see the same change");

  stopB();
  store.set({ fetching: false });
  assert.deepEqual(a, [false, true, false], "the live subscriber keeps going");
  assert.deepEqual(b, [false, true], "the unsubscribed one stops");
});

test("the store does not share its snapshot with the initial object", () => {
  const initial = { saving: false };
  const store = createStore(initial);
  store.set({ saving: true });
  assert.equal(initial.saving, false, "mutating the store must not reach back into the caller's object");
});
