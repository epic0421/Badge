import { test } from "node:test";
import assert from "node:assert/strict";

import { createCollectionStore } from "../../public/js/lib/collection-store.js";

// The rule these pin down: a refresh mid-save brings the grid back, and a refresh at any other time
// brings back nothing. Both halves matter — a collection that outlives the save that justified it is
// a stale grid a later load can't tell from a live one.

/** A minimal sessionStorage stand-in, so the storage rules are testable without a DOM. */
const memoryStorage = (initial = {}) => {
  const data = { ...initial };
  return {
    getItem: (k) => (k in data ? data[k] : null),
    setItem: (k, v) => (data[k] = String(v)),
    removeItem: (k) => delete data[k],
    _dump: () => data,
  };
};

/** Storage that throws on every call, the way some browsers do in private mode. */
const hostileStorage = () => {
  const boom = () => {
    throw new Error("SecurityError");
  };
  return { getItem: boom, setItem: boom, removeItem: boom };
};

const clip = (over = {}) => ({
  link: "https://medal.tv/games/fps/clips/i-abc123",
  title: "Clutch",
  url: "https://cdn.medal.tv/clip.mp4",
  selected: true,
  ...over,
});

test("a saved collection comes back", () => {
  const store = createCollectionStore(memoryStorage());
  const clips = [clip(), clip({ link: "https://medal.tv/games/fps/clips/i-def456", title: "Second" })];

  store.save(clips);
  assert.deepEqual(store.load(), clips);
});

test("saving doesn't touch the caller's clips", () => {
  // The store strips fields on the way out; `state.clips` must keep them, or the live page would
  // lose the flags it uses to drive its own size probes.
  const store = createCollectionStore(memoryStorage());
  const clips = [clip({ sizeQueued: true, linkWaiting: true })];

  store.save(clips);
  assert.equal(clips[0].sizeQueued, true);
  assert.equal(clips[0].linkWaiting, true);
});

test("work-in-progress fields don't survive the round trip", () => {
  // `sizeQueued` means "a probe is already coming for me". Stored, it means no probe is ever coming
  // and the card never gets a size. `linkWaiting` is dropped so a restored card says "getting
  // link…" — true again once the new page starts its own pass — rather than "no link yet" about a
  // pass that no longer exists.
  const store = createCollectionStore(memoryStorage());
  store.save([clip({ sizeQueued: true, linkWaiting: false })]);

  const [restored] = store.load();
  assert.equal("sizeQueued" in restored, false);
  assert.equal("linkWaiting" in restored, false);
});

test("the fields the page paints from do survive", () => {
  // `sizeProbed` is how the summary line decides whether to show a trailing "+", `selected` is the
  // user's ticks, and `linkFailed` is the only thing that lets a card say "unavailable" instead of
  // promising a link pass that isn't coming.
  const store = createCollectionStore(memoryStorage());
  store.save([clip({ sizeBytes: 1234, sizeProbed: true, selected: false, linkFailed: true })]);

  const [restored] = store.load();
  assert.equal(restored.sizeBytes, 1234);
  assert.equal(restored.sizeProbed, true);
  assert.equal(restored.selected, false);
  assert.equal(restored.linkFailed, true);
});

test("clearing empties it", () => {
  const store = createCollectionStore(memoryStorage());
  store.save([clip()]);
  store.clear();
  assert.deepEqual(store.load(), []);
});

test("an empty collection is an empty load, not a crash", () => {
  const store = createCollectionStore(memoryStorage());
  assert.deepEqual(store.load(), []);
  store.save([]);
  assert.deepEqual(store.load(), []);
});

test("junk in storage is treated as nothing stored", () => {
  // Storage is user-editable and shared with any extension that can touch the page, so a load has
  // to survive anything being in there.
  for (const junk of ["not json", "[]", "{}", "null", "42", '"a string"', '[null, 3, "x"]']) {
    const storage = memoryStorage({ "medal.collection": junk });
    const store = createCollectionStore(storage);
    const loaded = store.load();
    assert.ok(Array.isArray(loaded), `${junk}: still an array`);
    assert.ok(loaded.every((c) => c && typeof c === "object"), `${junk}: only objects`);
  }
});

test("a storage that throws is invisible", () => {
  // Private-mode and quota failures must not take the page down — the collection is a convenience.
  const store = createCollectionStore(hostileStorage());
  store.save([clip()]);
  assert.deepEqual(store.load(), []);
  store.clear();
});

test("only this tab's collection is remembered", () => {
  // The point of sessionStorage over localStorage: "a save is running" is a fact about the server,
  // but the grid belongs to one tab. Two tabs get two stores, so a second tab's "Clear collection"
  // can't empty the grid the first tab is watching.
  const tabA = memoryStorage();
  const tabB = memoryStorage();
  const storeA = createCollectionStore(tabA);
  const storeB = createCollectionStore(tabB);

  storeA.save([clip()]);
  assert.deepEqual(storeB.load(), [], "a fresh tab sees nothing");

  storeB.clear();
  assert.equal(storeA.load().length, 1, "and clearing another tab's changes nothing");
});
