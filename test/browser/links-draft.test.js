import { test } from "node:test";
import assert from "node:assert/strict";

import { MAX_DRAFT_CHARS, loadLinksDraft, saveLinksDraft } from "../../public/js/lib/links-draft.js";

// The box's text is the only part of the page the server can't hand back, so the round-trip through
// storage is the whole feature. A fake storage keeps that testable without web storage, the same way
// ./downloaded.test.js does for the skip preference.

/** A tiny stand-in for localStorage. `broken` makes every call throw, as private mode can. */
function fakeStorage(initial = {}, { broken = false } = {}) {
  const data = new Map(Object.entries(initial));
  const boom = () => {
    throw new Error("storage disabled");
  };
  return {
    getItem: broken ? boom : (k) => (data.has(k) ? data.get(k) : null),
    setItem: broken ? boom : (k, v) => data.set(k, v),
    _dump: () => Object.fromEntries(data),
  };
}

const KEY = "badge.linksDraft";

test("a saved draft comes back", () => {
  const storage = fakeStorage();
  saveLinksDraft("https://medal.tv/clips/one\nhttps://medal.tv/u/exampleuser", storage);
  assert.equal(loadLinksDraft(storage), "https://medal.tv/clips/one\nhttps://medal.tv/u/exampleuser");
  assert.deepEqual(Object.keys(storage._dump()), [KEY], "one key, and it's the draft's own");
});

test("an empty box is stored as empty, so a cleared box stays cleared", () => {
  const storage = fakeStorage({ [KEY]: "https://medal.tv/clips/one" });
  saveLinksDraft("", storage);
  assert.equal(loadLinksDraft(storage), "");
});

test("nothing stored means an empty box", () => {
  assert.equal(loadLinksDraft(fakeStorage()), "");
});

test("storage that throws costs the memory, not the keystroke", () => {
  const storage = fakeStorage({}, { broken: true });
  assert.equal(saveLinksDraft("https://medal.tv/clips/one", storage), false);
  assert.equal(loadLinksDraft(storage), "");
});

test("a draft past the cap is refused rather than truncating the box", () => {
  const storage = fakeStorage();
  const tooBig = "x".repeat(MAX_DRAFT_CHARS + 1);
  assert.equal(saveLinksDraft(tooBig, storage), false);
  assert.deepEqual(storage._dump(), {}, "a refused write stores nothing at all");
  assert.equal(saveLinksDraft("x".repeat(MAX_DRAFT_CHARS), storage), true, "the cap itself is allowed");
});

test("a non-string in storage is treated as no draft", () => {
  // Not something this page writes, but a stale key from an older build is a real possibility.
  const storage = fakeStorage({ [KEY]: null });
  assert.equal(loadLinksDraft(storage), "");
});
