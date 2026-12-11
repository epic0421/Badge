import { test } from "node:test";
import assert from "node:assert/strict";

import { MAX_CARDS, MAX_CLIENTS, createCollectionStore } from "../../src/collection/store.js";

// The store is the grid, held per browser. What's pinned down here is the shape of the three writes
// (replace, tick, empty) and the two limits that stop a scripted client growing it without bound.

const card = (link, extra = {}) => ({ link, title: link.split("/").pop(), ...extra });

test("a browser with nothing stored has no collection", () => {
  const store = createCollectionStore();
  assert.equal(store.get("a".repeat(32)), null);
  assert.equal(store.has("a".repeat(32)), false);
});

test("a write replaces the whole grid, and echoes what it kept", () => {
  const store = createCollectionStore();
  const id = "a".repeat(32);

  store.set(id, [card("https://medal.tv/c/1"), card("https://medal.tv/c/2")]);
  assert.deepEqual(
    store.get(id).map((c) => c.link),
    ["https://medal.tv/c/1", "https://medal.tv/c/2"],
  );

  // Wholesale, not merged: a card missing from the second write is gone, because the page always
  // sends the whole grid it's showing and a merge would have to guess what "absent" meant.
  const kept = store.set(id, [card("https://medal.tv/c/3")]);
  assert.deepEqual(kept.map((c) => c.link), ["https://medal.tv/c/3"]);
  assert.deepEqual(store.get(id).map((c) => c.link), ["https://medal.tv/c/3"]);
});

test("a card that isn't clip-shaped is dropped rather than stored", () => {
  const store = createCollectionStore();
  const kept = store.set("a".repeat(32), [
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
  const kept = store.set("a".repeat(32), cards);
  assert.equal(kept.length, MAX_CARDS);
  assert.equal(kept[0].link, "https://medal.tv/c/0", "losing the tail of a list beats losing the list");
});

test("a non-array write stores nothing rather than throwing", () => {
  const store = createCollectionStore();
  assert.deepEqual(store.set("a".repeat(32), undefined), []);
  assert.deepEqual(store.set("a".repeat(32), "clips"), []);
});

test("ticking a clip is one write, and doesn't rewrite the grid", () => {
  const store = createCollectionStore();
  const id = "a".repeat(32);
  store.set(id, [card("https://medal.tv/c/1"), card("https://medal.tv/c/2")]);

  const cards = store.patchSelection(id, [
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
  assert.equal(store.get(id).length, 2, "the grid is still the grid");
});

test("ticking a clip that isn't on screen is ignored, not added", () => {
  const store = createCollectionStore();
  const id = "a".repeat(32);
  store.set(id, [card("https://medal.tv/c/1")]);
  const cards = store.patchSelection(id, [{ link: "https://medal.tv/c/ghost", selected: true }]);
  assert.equal(cards.length, 1, "selection is a property of a clip that's already there");
});

test("ticking nothing at all still leaves the grid alone", () => {
  const store = createCollectionStore();
  const id = "a".repeat(32);
  store.set(id, [card("https://medal.tv/c/1")]);
  assert.equal(store.patchSelection(id, undefined).length, 1);
  assert.equal(store.patchSelection(id, [{ selected: false }]).length, 1, "an update with no link is skipped");
});

test("patching a browser with no collection says so instead of quietly doing nothing", () => {
  // The page needs the difference: "gone" means push the whole grid, "applied" means the tick landed.
  const store = createCollectionStore();
  assert.equal(store.patchSelection("b".repeat(32), [{ link: "https://medal.tv/c/1", selected: true }]), null);
});

test("clearing empties one browser's grid and leaves the others", () => {
  const store = createCollectionStore();
  store.set("a".repeat(32), [card("https://medal.tv/c/1")]);
  store.set("b".repeat(32), [card("https://medal.tv/c/2")]);

  assert.equal(store.clear("a".repeat(32)), true);
  assert.equal(store.get("a".repeat(32)), null);
  assert.equal(store.clear("a".repeat(32)), false, "clearing twice is not an error");
  assert.equal(store.get("b".repeat(32)).length, 1);
});

test("browsers past the client cap evict the oldest collection, never the newest", () => {
  const store = createCollectionStore();
  const newest = "f".repeat(32);
  for (let i = 0; i < MAX_CLIENTS; i += 1) store.set(`${i.toString(16)}`.repeat(32), [card(`https://medal.tv/c/${i}`)]);
  assert.equal(store.clientCount(), MAX_CLIENTS);

  store.set(newest, [card("https://medal.tv/c/new")]);
  assert.equal(store.clientCount(), MAX_CLIENTS, "the cap holds");
  assert.notEqual(store.get(newest), null, "the client that filled the store isn't the one evicted");
  assert.equal(store.get("0".repeat(32)), null, "the least recently written one is");
});

test("a read keeps a collection alive", () => {
  // A tab left open only ever reads while another tab writes; reaping on write-time alone would drop
  // the grid out from under it.
  const store = createCollectionStore();
  const id = "a".repeat(32);
  store.set(id, [card("https://medal.tv/c/1")]);
  const before = store.get(id);
  assert.notEqual(before, null);
  assert.equal(store.get(id), before, "the same cards, not a copy that lost a write");
});

// ---- mergeCards: the write a page makes as it's being torn down ----

test("merging lays a card over the one it matches, in the same slot", () => {
  const store = createCollectionStore();
  const id = "a".repeat(32);
  store.set(id, [card("https://medal.tv/c/1"), card("https://medal.tv/c/2"), card("https://medal.tv/c/3")]);

  const merged = store.mergeCards(id, [card("https://medal.tv/c/2", { size: 4096, probed: true })]);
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
  const id = "a".repeat(32);
  store.set(id, [card("https://medal.tv/c/1")]);

  const merged = store.mergeCards(id, [card("https://medal.tv/c/2", { size: 10 })]);
  assert.deepEqual(merged.map((c) => c.link), ["https://medal.tv/c/1", "https://medal.tv/c/2"]);
});

test("merging can never remove a card", () => {
  // The reason the page falls back to a full PUT when its grid shrank. A patch that could delete
  // would have to enumerate what it left out, which is the whole grid again.
  const store = createCollectionStore();
  const id = "a".repeat(32);
  store.set(id, [card("https://medal.tv/c/1"), card("https://medal.tv/c/2")]);

  const merged = store.mergeCards(id, [card("https://medal.tv/c/1")]);
  assert.equal(merged.length, 2);
});

test("a merge past the card cap keeps what fits and drops the rest", () => {
  const store = createCollectionStore();
  const id = "a".repeat(32);
  const existing = Array.from({ length: MAX_CARDS }, (_, i) => card(`https://medal.tv/c/${i}`));
  store.set(id, existing);

  const merged = store.mergeCards(id, [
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
  const id = "a".repeat(32);
  store.set(id, [card("https://medal.tv/c/1")]);

  const merged = store.mergeCards(id, [{ title: "orphan" }, null, "nonsense"]);
  assert.equal(merged.length, 1);
});

test("merging into a browser with nothing stored says so", () => {
  // Same signal the selection patch gives: the collection aged out or the server restarted, and the
  // page's only correct move is to push the whole grid.
  const store = createCollectionStore();
  assert.equal(store.mergeCards("b".repeat(32), [card("https://medal.tv/c/1")]), null);
});

test("a merge sanitises the cards it's given, exactly as a write does", () => {
  const store = createCollectionStore();
  const id = "a".repeat(32);
  store.set(id, [card("https://medal.tv/c/1")]);

  const oversized = { link: "https://medal.tv/c/1", title: "x".repeat(10_000) };
  const merged = store.mergeCards(id, [oversized]);
  assert.ok(merged[0].title.length < 10_000, "a patch is not a way around the card limits");
});
