import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { MAX_CARDS, createCollectionStore } from "../../src/collection/store.js";

// The store is the one grid. What's pinned down here is the shape of the writes (replace, tick,
// merge, empty), the card cap that stops a scripted client growing it without bound, and the file
// that makes it survive a restart.

const card = (link, extra = {}) => ({ link, title: link.split("/").pop(), ...extra });

/** A store backed by a throwaway file, so persistence is exercised for real. */
function fileStore(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "badge-collection-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "collection.json");
  return { file, store: createCollectionStore({ file }) };
}

test("a fresh store has an empty grid", () => {
  const store = createCollectionStore();
  assert.deepEqual(store.get(), []);
});

test("a write replaces the whole grid, and echoes what it kept", () => {
  const store = createCollectionStore();

  store.set([card("https://medal.tv/c/1"), card("https://medal.tv/c/2")]);
  assert.deepEqual(
    store.get().map((c) => c.link),
    ["https://medal.tv/c/1", "https://medal.tv/c/2"],
  );

  // Wholesale, not merged: a card missing from the second write is gone, because the page always
  // sends the whole grid it's showing and a merge would have to guess what "absent" meant.
  const kept = store.set([card("https://medal.tv/c/3")]);
  assert.deepEqual(kept.map((c) => c.link), ["https://medal.tv/c/3"]);
  assert.deepEqual(store.get().map((c) => c.link), ["https://medal.tv/c/3"]);
});

test("a saved clip's savedAs and savedAt survive the round trip", () => {
  const store = createCollectionStore();
  const kept = store.set([card("https://medal.tv/c/1", { savedAs: "My Clip.mp4", savedAt: "2026-01-01T00:00:00.000Z" })]);
  assert.equal(kept[0].savedAs, "My Clip.mp4");
  assert.equal(kept[0].savedAt, "2026-01-01T00:00:00.000Z");

  // A card that was never saved carries them as empty, so a page can tell the two apart.
  const plain = store.set([card("https://medal.tv/c/2")]);
  assert.equal(plain[0].savedAs, "");
  assert.equal(plain[0].savedAt, "");
});

test("a card that isn't clip-shaped is dropped rather than stored", () => {
  const store = createCollectionStore();
  const kept = store.set([
    null,
    "not an object",
    {}, // no link and no url: a tile that does nothing when clicked
    { title: "no way to open it" },
    card("https://medal.tv/c/ok"),
    { url: "https://cdn.medal.tv/mediac/x.mp4" }, // a cdn url alone is still openable
  ]);
  assert.deepEqual(kept.map((c) => c.link || c.url), ["https://medal.tv/c/ok", "https://cdn.medal.tv/mediac/x.mp4"]);
});

test("a write past the card cap keeps the head of the list, not the tail", () => {
  const store = createCollectionStore();
  const cards = Array.from({ length: MAX_CARDS + 50 }, (_, i) => card(`https://medal.tv/c/${i}`));
  const kept = store.set(cards);
  assert.equal(kept.length, MAX_CARDS);
  assert.equal(kept[0].link, "https://medal.tv/c/0", "losing the tail of a list beats losing the list");
});

test("a non-array write stores nothing rather than throwing", () => {
  const store = createCollectionStore();
  assert.deepEqual(store.set(undefined), []);
  assert.deepEqual(store.set("clips"), []);
});

test("ticking a clip is one write, and doesn't rewrite the grid", () => {
  const store = createCollectionStore();
  store.set([card("https://medal.tv/c/1"), card("https://medal.tv/c/2")]);

  const cards = store.patchSelection([
    { link: "https://medal.tv/c/1", selected: false },
    { link: "https://medal.tv/c/2", selected: true },
  ]);
  assert.deepEqual(
    cards.map((c) => [c.link, c.selected]),
    [
      ["https://medal.tv/c/1", false],
      ["https://medal.tv/c/2", true],
    ],
  );
  assert.equal(store.get().length, 2, "the grid is still the grid");
});

test("ticking a clip that isn't on screen is ignored, not added", () => {
  const store = createCollectionStore();
  store.set([card("https://medal.tv/c/1")]);
  const cards = store.patchSelection([{ link: "https://medal.tv/c/ghost", selected: true }]);
  assert.equal(cards.length, 1, "selection is a property of a clip that's already there");
});

test("ticking nothing at all still leaves the grid alone", () => {
  const store = createCollectionStore();
  store.set([card("https://medal.tv/c/1")]);
  assert.equal(store.patchSelection(undefined).length, 1);
  assert.equal(store.patchSelection([{ selected: false }]).length, 1, "an update with no link is skipped");
});

test("patching an empty grid says so instead of quietly doing nothing", () => {
  // The page needs the difference: "gone" means push the whole grid, "applied" means the tick landed.
  const store = createCollectionStore();
  assert.equal(store.patchSelection([{ link: "https://medal.tv/c/1", selected: true }]), null);
});

test("clearing empties the grid, and clearing twice is not an error", () => {
  const store = createCollectionStore();
  store.set([card("https://medal.tv/c/1")]);
  assert.equal(store.clear(), true);
  assert.deepEqual(store.get(), []);
  assert.equal(store.clear(), false);
});

// ---- mergeCards: the write a page makes as it's being torn down ----

test("merging lays a card over the one it matches, in the same slot", () => {
  const store = createCollectionStore();
  store.set([card("https://medal.tv/c/1"), card("https://medal.tv/c/2"), card("https://medal.tv/c/3")]);

  const merged = store.mergeCards([card("https://medal.tv/c/2", { size: 4096, probed: true })]);
  assert.deepEqual(
    merged.map((c) => c.link),
    ["https://medal.tv/c/1", "https://medal.tv/c/2", "https://medal.tv/c/3"],
    "the grid keeps its order — a merge must not reshuffle what the page is looking at",
  );
  assert.equal(merged[1].size, 4096);
  assert.equal(merged[1].probed, true);
  assert.equal(merged[0].size, 0, "cards nobody mentioned are left alone");
});

test("merging adds a card the grid doesn't have yet, at the end", () => {
  // A link pass that resolved a new clip's size between pushes is exactly this: the card is new to
  // the server but the grid around it is unchanged, so only the new card needs sending.
  const store = createCollectionStore();
  store.set([card("https://medal.tv/c/1")]);

  const merged = store.mergeCards([card("https://medal.tv/c/2", { size: 10 })]);
  assert.deepEqual(merged.map((c) => c.link), ["https://medal.tv/c/1", "https://medal.tv/c/2"]);
});

test("merging can never remove a card", () => {
  // The reason the page falls back to a full PUT when its grid shrank. A patch that could delete
  // would have to enumerate what it left out, which is the whole grid again.
  const store = createCollectionStore();
  store.set([card("https://medal.tv/c/1"), card("https://medal.tv/c/2")]);

  const merged = store.mergeCards([card("https://medal.tv/c/1")]);
  assert.equal(merged.length, 2);
});

test("a merge past the card cap keeps what fits and drops the rest", () => {
  const store = createCollectionStore();
  const existing = Array.from({ length: MAX_CARDS }, (_, i) => card(`https://medal.tv/c/${i}`));
  store.set(existing);

  const merged = store.mergeCards([
    card("https://medal.tv/c/0", { size: 7 }),
    card("https://medal.tv/c/new-1"),
    card("https://medal.tv/c/new-2"),
  ]);
  assert.equal(merged.length, MAX_CARDS, "the cap holds against a merge as it does against a write");
  assert.equal(merged[0].size, 7, "updating a card already in the grid isn't limited by the cap");
  assert.equal(merged.some((c) => c.link === "https://medal.tv/c/new-1"), false);
});

test("a card with no link can't be merged, so it's skipped rather than appended", () => {
  // Without a link there's nothing to match it against, and appending it would grow the grid with a
  // card no later write could ever update or remove.
  const store = createCollectionStore();
  store.set([card("https://medal.tv/c/1")]);

  const merged = store.mergeCards([{ title: "orphan" }, null, "nonsense"]);
  assert.equal(merged.length, 1);
});

test("merging into an empty grid says so", () => {
  // Same signal the selection patch gives: the grid was cleared or the server restarted, and the
  // page's only correct move is to push the whole grid.
  const store = createCollectionStore();
  assert.equal(store.mergeCards([card("https://medal.tv/c/1")]), null);
});

test("a merge sanitises the cards it's given, exactly as a write does", () => {
  const store = createCollectionStore();
  store.set([card("https://medal.tv/c/1")]);

  const oversized = { link: "https://medal.tv/c/1", title: "x".repeat(10_000) };
  const merged = store.mergeCards([oversized]);
  assert.ok(merged[0].title.length < 10_000, "a patch is not a way around the card limits");
});

// ---- persistence: the grid survives a restart ----

test("a flush writes the grid, and a new store reads it back", (t) => {
  const { file, store } = fileStore(t);
  store.set([card("https://medal.tv/c/1", { size: 500 }), card("https://medal.tv/c/2", { selected: false })]);
  store.flush();

  assert.ok(fs.existsSync(file), "the file is created on the first write");
  const reopened = createCollectionStore({ file });
  assert.deepEqual(
    reopened.get().map((c) => [c.link, c.size, c.selected]),
    [
      ["https://medal.tv/c/1", 500, true],
      ["https://medal.tv/c/2", 0, false],
    ],
    "display state round-trips through the file",
  );
});

test("a clear is persisted, so a restart doesn't resurrect a cleared grid", (t) => {
  const { file, store } = fileStore(t);
  store.set([card("https://medal.tv/c/1")]);
  store.flush();
  store.clear();
  store.flush();

  assert.deepEqual(createCollectionStore({ file }).get(), []);
});

test("a corrupt file starts empty rather than throwing", (t) => {
  const { file, store } = fileStore(t);
  store.set([card("https://medal.tv/c/1")]);
  store.flush();
  fs.writeFileSync(file, "{ this is not json");

  assert.deepEqual(createCollectionStore({ file }).get(), [], "a half-written file is treated as empty");
});

test("a file that isn't a JSON array starts empty", (t) => {
  const { file } = fileStore(t);
  fs.writeFileSync(file, JSON.stringify({ clips: [] })); // an object, not the array we write
  assert.deepEqual(createCollectionStore({ file }).get(), []);
});

test("a write failure is swallowed, not thrown, so the grid keeps serving", (t) => {
  // Point the store at a path whose parent can't be made a directory: a file where a folder must be.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "badge-collection-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "blocker"), "not a directory");
  const store = createCollectionStore({ file: path.join(dir, "blocker", "collection.json") });

  store.set([card("https://medal.tv/c/1")]);
  assert.doesNotThrow(() => store.flush(), "a failed disk write must not take the request down with it");
  assert.equal(store.get().length, 1, "the in-memory grid is still authoritative");
});

test("an in-memory store never touches the disk", () => {
  const store = createCollectionStore();
  store.set([card("https://medal.tv/c/1")]);
  assert.doesNotThrow(() => store.flush(), "flush with no file is a no-op");
});
