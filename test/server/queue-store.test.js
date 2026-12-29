import { test } from "node:test";
import assert from "node:assert/strict";

import { MAX_CARDS, createQueueStore } from "../../src/queue/store.js";
import { MAX_CARD_BYTES } from "../../src/queue/cards.js";

// The queue changes by *operations*, and this file is where that's pinned. Each one touches only the
// fields it's named for, which is what makes a write from a stale tab safe: a page that has never
// heard of a clip can name it all it likes and can't replace the stored card with its own blank one.
// The stale-tab cases are near the bottom, and they're the reason there is no whole-queue write.
//
// Nothing here touches a file, because nothing here writes one: the queue, the done list and the
// saved-clip ids are process memory, and the last block pins what a restart means.

const card = (link, extra = {}) => ({ link, title: link.split("/").pop(), ...extra });

const links = (store) => store.get().map((c) => c.link);

// ---- addClips ----

test("a fresh store has an empty grid", () => {
  assert.deepEqual(createQueueStore().get(), []);
});

test("adding clips appends them in order and echoes the grid", () => {
  const store = createQueueStore();

  const { cards, added, dropped } = store.addClips([card("https://medal.tv/c/1"), card("https://medal.tv/c/2")]);
  assert.equal(added, 2);
  assert.equal(dropped, 0);
  assert.deepEqual(cards.map((c) => c.link), ["https://medal.tv/c/1", "https://medal.tv/c/2"]);
  assert.deepEqual(links(store), ["https://medal.tv/c/1", "https://medal.tv/c/2"]);
});

test("adding at the start puts them above what's already there", () => {
  const store = createQueueStore();
  store.addClips([card("https://medal.tv/c/old")]);

  const { cards } = store.addClips([card("https://medal.tv/c/new")], { at: "start" });
  assert.deepEqual(cards.map((c) => c.link), ["https://medal.tv/c/new", "https://medal.tv/c/old"]);
});

test("a clip the grid already holds is skipped, not duplicated", () => {
  // Two tabs pasting the same link, a scrape that streams a clip it already streamed, a page that
  // re-runs a fetch — all of them arrive here, and none may produce a second tile for one clip.
  const store = createQueueStore();
  store.addClips([card("https://medal.tv/c/1", { title: "first" })]);

  const { cards, added } = store.addClips([card("https://medal.tv/c/1", { title: "second" })]);
  assert.equal(added, 0);
  assert.equal(cards.length, 1);
  assert.equal(cards[0].title, "first", "the stored card is left alone, not overwritten");
});

test("the dedupe is by clip, so the two spellings of a link agree", () => {
  // The page spells a clip's page `/clips/abc`; a profile link spells it `/games/rl/clips/abc`. Same
  // clip, one tile.
  const store = createQueueStore();
  store.addClips([card("https://medal.tv/games/rl/clips/abc")]);

  const { added } = store.addClips([card("https://medal.tv/clips/abc")]);
  assert.equal(added, 0);
  assert.equal(store.get().length, 1);
});

test("a card that isn't clip-shaped is dropped rather than stored", () => {
  const store = createQueueStore();
  const { cards } = store.addClips([
    null,
    "not an object",
    {}, // no link and no url: a tile that does nothing when clicked
    { title: "no way to open it" },
    card("https://medal.tv/c/ok"),
    { url: "https://cdn.medal.tv/mediac/x.mp4" }, // URL-only cards are rejected: downloads need a Medal link
  ]);
  assert.deepEqual(cards.map((c) => c.link), ["https://medal.tv/c/ok"]);
});

test("a card with no link is rejected", () => {
  const store = createQueueStore();
  const { added } = store.addClips([{ url: "https://cdn.medal.tv/a.mp4" }]);
  assert.equal(added, 0);
  assert.equal(store.get().length, 0);
});

test("adding past the card cap keeps what fits and reports the rest", () => {
  const store = createQueueStore();
  const cards = Array.from({ length: MAX_CARDS + 50 }, (_, i) => card(`https://medal.tv/c/${i}`));

  const { cards: kept, added, dropped } = store.addClips(cards);
  assert.equal(kept.length, MAX_CARDS);
  assert.equal(added, MAX_CARDS);
  assert.equal(dropped, 50, "the caller is told how many clips didn't fit, so it can say so");
  assert.equal(kept[0].link, "https://medal.tv/c/0", "losing the tail of a list beats losing the list");
});

test("a full queue reports every new clip as dropped", () => {
  const store = createQueueStore();
  store.addClips(Array.from({ length: MAX_CARDS }, (_, i) => card(`https://medal.tv/c/${i}`)));

  const { added, dropped } = store.addClips([card("https://medal.tv/c/extra")]);
  assert.equal(added, 0);
  assert.equal(dropped, 1);
});

test("the cap counts the done list as well as the queue", () => {
  // A queue capped on its own would let a session that saved 5 000 clips accept 5 000 more, and the
  // page's "the newest N weren't saved" would be describing a total the server never agreed to hold.
  const store = createQueueStore();
  const half = Math.floor(MAX_CARDS / 2);
  // `/clips/<id>` spellings, because a save matches by clip id and `markSaved` has to find them.
  store.addClips(Array.from({ length: MAX_CARDS }, (_, i) => card(`https://medal.tv/clips/c${i}`)));
  for (let i = 0; i < half; i += 1) store.markSaved(`https://medal.tv/clips/c${i}`, `${i}.mp4`, "t");
  assert.equal(store.get().length, MAX_CARDS - half);
  assert.equal(store.getDone().length, half);

  const { added, dropped } = store.addClips([card("https://medal.tv/clips/extra")]);
  assert.equal(added, 0, "there is no room left, even though the queue itself is half empty");
  assert.equal(dropped, 1);
});

test("a non-array add stores nothing rather than throwing", () => {
  const store = createQueueStore();
  assert.deepEqual(store.addClips(undefined).cards, []);
  assert.deepEqual(store.addClips("clips").cards, []);
});

test("an add sanitises the cards it's given", () => {
  const store = createQueueStore();
  const { cards } = store.addClips([{ link: "https://medal.tv/c/1", title: "x".repeat(10_000) }]);
  assert.ok(cards[0].title.length < 10_000, "an operation is not a way around the card limits");
});

test("a saved clip queued again gets a card with no save mark, and the row keeps its own", () => {
  // "Download again" is an add: the queue card is fresh, so it carries none of the old save's name —
  // the next batch picks its own, and a stale name on a queued card would read as "already on disk
  // under this name" for a file the next save may not write. The record's row keeps its name.
  const store = createQueueStore();
  store.addClips([card("https://medal.tv/clips/abc")]);
  store.markSaved("https://medal.tv/clips/abc", "abc.mp4", "2026-01-01T00:00:00.000Z");
  assert.equal(store.getDone()[0].savedAs, "abc.mp4");

  store.addClips([card("https://medal.tv/clips/abc")], { at: "start" });
  assert.equal(store.get()[0].savedAs, "");
  assert.equal(store.get()[0].savedAt, "");
  assert.equal(store.get()[0].doneId, undefined, "a queue card is not a row, so it carries no handle");
  assert.equal(store.getDone()[0].savedAs, "abc.mp4", "the row keeps its name");
});

// ---- reorderSlots ----

test("reordering slots puts a profile's clips in the order its finished read reports", () => {
  const store = createQueueStore();
  store.addClips([card("https://medal.tv/clips/a"), card("https://medal.tv/clips/b"), card("https://medal.tv/clips/c")]);

  const moved = store.reorderSlots(["clip:a", "clip:b", "clip:c"], ["clip:c", "clip:b", "clip:a"]);
  assert.equal(moved, 2, "the two ends swapped; the middle stayed put");
  assert.deepEqual(links(store), ["https://medal.tv/clips/c", "https://medal.tv/clips/b", "https://medal.tv/clips/a"]);
});

test("a reorder only moves the clips it was given, and leaves the rest of the grid where it is", () => {
  const store = createQueueStore();
  store.addClips([
    card("https://medal.tv/clips/keep1"),
    card("https://medal.tv/clips/a"),
    card("https://medal.tv/clips/keep2"),
    card("https://medal.tv/clips/b"),
    card("https://medal.tv/clips/keep3"),
  ]);

  store.reorderSlots(["clip:a", "clip:b"], ["clip:b", "clip:a"]);
  assert.deepEqual(links(store), [
    "https://medal.tv/clips/keep1",
    "https://medal.tv/clips/b",
    "https://medal.tv/clips/keep2",
    "https://medal.tv/clips/a",
    "https://medal.tv/clips/keep3",
  ]);
});

test("a reorder moves the cards, not their contents, so a link or size earned mid-read survives", () => {
  const store = createQueueStore();
  store.addClips([card("https://medal.tv/clips/a", { selected: false }), card("https://medal.tv/clips/b")]);
  store.stampUrl("https://medal.tv/clips/a", "https://cdn.medal.tv/a.mp4");
  store.stampSizes([{ link: "https://medal.tv/clips/b", size: 4096, probed: true }]);

  store.reorderSlots(["clip:a", "clip:b"], ["clip:b", "clip:a"]);

  const [first, second] = store.get();
  assert.equal(first.link, "https://medal.tv/clips/b");
  assert.equal(first.size, 4096, "the size came along with its card");
  assert.equal(second.link, "https://medal.tv/clips/a");
  assert.equal(second.url, "https://cdn.medal.tv/a.mp4", "and so did the link");
  assert.equal(second.selected, false, "and what the user ticked");
});

test("a reorder of one clip, or of nothing, is a no-op", () => {
  const store = createQueueStore();
  store.addClips([card("https://medal.tv/clips/a"), card("https://medal.tv/clips/b")]);

  assert.equal(store.reorderSlots(["clip:a"], ["clip:a"]), 0);
  assert.equal(store.reorderSlots([], []), 0);
  assert.equal(store.reorderSlots(["clip:x", "clip:y"], ["clip:y", "clip:x"]), 0, "none of them are on the grid");
  assert.deepEqual(links(store), ["https://medal.tv/clips/a", "https://medal.tv/clips/b"]);
});

test("a reorder leaves the done list alone", () => {
  // The record's order is the order clips were written to disk — a fact about the past, not a layout.
  const store = createQueueStore();
  store.addClips([card("https://medal.tv/clips/a"), card("https://medal.tv/clips/b")]);
  store.markSaved("https://medal.tv/clips/a", "a.mp4", "2026-01-01T00:00:00.000Z");
  store.addClips([card("https://medal.tv/clips/a")]);
  store.markSaved("https://medal.tv/clips/b", "b.mp4", "2026-01-02T00:00:00.000Z");

  store.reorderSlots(["clip:a", "clip:b"], ["clip:b", "clip:a"]);
  assert.deepEqual(
    store.getDone().map((row) => row.savedAs),
    ["a.mp4", "b.mp4"],
  );
});

// ---- outstandingTargets ----

test("what the queue still owes splits into the clips owed a link and the ones owed a size", () => {
  const store = createQueueStore();
  store.addClips([
    card("https://medal.tv/clips/sized", { url: "https://cdn.medal.tv/x.mp4" }),
    card("https://medal.tv/clips/unmeasured", { url: "https://cdn.medal.tv/y.mp4" }),
    card("https://medal.tv/clips/disguised", { url: "" }),
  ]);
  // One of them is already settled, so it isn't owed anything.
  store.stampSizes([{ link: "https://medal.tv/clips/sized", size: 100, probed: true }]);

  const { urls, sizes } = store.outstandingTargets();
  assert.deepEqual(sizes.map((t) => t.link), ["https://medal.tv/clips/unmeasured"], "only the unmeasured clip with a url");
  assert.deepEqual(urls.map((t) => t.link), ["https://medal.tv/clips/disguised"], "only the clip with no url");
  assert.equal(urls[0].linkFailed, false, "the refusal marks travel so the caller can apply the retry rule");
});

test("a nonzero size is final even when the probed flag is false", () => {
  const store = createQueueStore();
  store.addClips([card("https://medal.tv/clips/sized", { url: "https://cdn.medal.tv/x.mp4", size: 100, probed: false })]);

  assert.deepEqual(store.sizeTargets(), [], "a known size must not be probed again");
  assert.deepEqual(store.outstandingTargets().sizes, [], "the sweep must agree with the stored finality rule");
});

test("outstandingTargets ignores the done list, because a saved clip's size and url are final", () => {
  const store = createQueueStore();
  store.addClips([card("https://medal.tv/clips/a", { url: "https://cdn.medal.tv/a.mp4" })]);
  store.markSaved("https://medal.tv/clips/a", "a.mp4", "2026-01-01T00:00:00.000Z");
  // The saved row still has no size, but re-probing it would be paying a CDN round trip for a number
  // the done list is already showing.
  assert.deepEqual(store.outstandingTargets().sizes, []);
});

// ---- removeClips ----

test("removing clips takes them out and leaves the rest in order", () => {
  const store = createQueueStore();
  store.addClips([card("https://medal.tv/c/1"), card("https://medal.tv/c/2"), card("https://medal.tv/c/3")]);

  const { cards, removed } = store.removeClips(["https://medal.tv/c/2"]);
  assert.equal(removed, 1);
  assert.deepEqual(cards.map((c) => c.link), ["https://medal.tv/c/1", "https://medal.tv/c/3"]);
});

test("removing matches by clip, so either spelling of the link works", () => {
  const store = createQueueStore();
  store.addClips([card("https://medal.tv/games/rl/clips/abc")]);

  assert.equal(store.removeClips(["https://medal.tv/clips/abc"]).removed, 1);
  assert.deepEqual(links(store), []);
});

test("removing a clip that isn't there is ignored", () => {
  // It may already have gone, from this tab or another. A second tab's remove arriving after this
  // tab's is the ordinary case, not an error.
  const store = createQueueStore();
  store.addClips([card("https://medal.tv/c/1")]);

  const { cards, removed } = store.removeClips(["https://medal.tv/c/ghost"]);
  assert.equal(removed, 0);
  assert.equal(cards.length, 1);
});

test("an empty or missing remove list leaves the grid alone", () => {
  const store = createQueueStore();
  store.addClips([card("https://medal.tv/c/1")]);
  assert.equal(store.removeClips(undefined).removed, 0);
  assert.equal(store.removeClips([]).removed, 0);
  assert.equal(store.removeClips([null, ""]).removed, 0);
  assert.equal(store.get().length, 1);
});

test("removing a queue tile leaves the record's rows for that clip alone", () => {
  // A queue tile and a record row are different facts about a clip — "it's waiting to download" and
  // "it's already on disk" — and deleting one says nothing about the other. A tile is removed by link;
  // a row is removed by its `doneId`, so the two never collide.
  const store = createQueueStore();
  store.addClips([card("https://medal.tv/clips/abc"), card("https://medal.tv/clips/keep")]);
  store.markSaved("https://medal.tv/clips/abc", "abc.mp4", "t");
  // The save moved `abc` out of the queue; ask for it again so it's in both lists at once.
  store.addClips([card("https://medal.tv/clips/abc")]);
  assert.equal(store.get().length, 2);
  assert.equal(store.getDone().length, 1);

  const { removed } = store.removeClips(["https://medal.tv/clips/abc"]);
  assert.equal(removed, 1, "only the tile left");
  assert.deepEqual(store.getDone().map((c) => c.savedAs), ["abc.mp4"], "the record's row stayed");
  assert.deepEqual(links(store), ["https://medal.tv/clips/keep"]);
});

test("removing a record row by its doneId leaves the queue and the clip's other rows alone", () => {
  // The same clip can hold several rows now, and "delete this row" has to mean this row. The handle is
  // the row's `doneId`, which the page reads back off the card.
  const store = createQueueStore();
  store.addClips([card("https://medal.tv/clips/abc")]);
  store.markSaved("https://medal.tv/clips/abc", "abc.mp4", "t");
  store.addClips([card("https://medal.tv/clips/abc")]);
  store.markSaved("https://medal.tv/clips/abc", "abc_2.mp4", "t");
  assert.equal(store.getDone().length, 2);
  const [first, second] = store.getDone();

  const { removed } = store.removeClips([], [first.doneId]);
  assert.equal(removed, 1);
  assert.deepEqual(store.getDone().map((c) => c.savedAs), ["abc_2.mp4"], "only the named row left");
  assert.equal(second.doneId, store.getDone()[0].doneId, "the other row kept its own handle");
});

// ---- setSelection ----

test("ticking clips changes only the tick", () => {
  const store = createQueueStore();
  store.addClips([card("https://medal.tv/c/1", { size: 4096 }), card("https://medal.tv/c/2")]);

  const { cards, changed } = store.setSelection([
    { link: "https://medal.tv/c/1", selected: false },
    { link: "https://medal.tv/c/2", selected: true },
  ]);
  assert.equal(changed, 1, "a tick that was already right isn't reported as a change");
  assert.deepEqual(
    cards.map((c) => [c.link, c.selected]),
    [
      ["https://medal.tv/c/1", false],
      ["https://medal.tv/c/2", true],
    ],
  );
  assert.equal(cards[0].size, 4096, "a tick never touches anything else about the clip");
});

test("ticking a clip that isn't in the queue is ignored, not added", () => {
  const store = createQueueStore();
  store.addClips([card("https://medal.tv/c/1")]);

  const { cards, changed } = store.setSelection([{ link: "https://medal.tv/c/ghost", selected: true }]);
  assert.equal(changed, 0);
  assert.equal(cards.length, 1, "selection is a property of a clip that's already there");
});

test("ticking a done clip does nothing", () => {
  // A done clip isn't in the next download, so there's nothing for its tick to mean — it gets its own
  // "Download again" instead.
  const store = createQueueStore();
  store.addClips([card("https://medal.tv/clips/abc")]);
  store.markSaved("https://medal.tv/clips/abc", "abc.mp4", "t");

  assert.equal(store.setSelection([{ link: "https://medal.tv/clips/abc", selected: false }]).changed, 0);
  assert.equal(store.getDone()[0].selected, true);
});

test("ticking nothing at all leaves the grid alone", () => {
  const store = createQueueStore();
  store.addClips([card("https://medal.tv/c/1")]);
  assert.equal(store.setSelection(undefined).changed, 0);
  assert.equal(store.setSelection([{ selected: false }]).changed, 0, "an update with no link is skipped");
  assert.equal(store.get().length, 1);
});

// ---- stampSizes ----

test("recording a size changes only the size", () => {
  const store = createQueueStore();
  store.addClips([card("https://medal.tv/c/1", { selected: false })]);

  const { cards, stamped } = store.stampSizes([{ link: "https://medal.tv/c/1", size: 250, probed: true }]);
  assert.equal(stamped, 1);
  assert.equal(cards[0].size, 250);
  assert.equal(cards[0].probed, true);
  assert.equal(cards[0].selected, false, "a size report can't touch a tick");
});

test("a size learned about a done clip still lands", () => {
  // The size job doesn't know or care which list a clip is in, and throwing away a size it paid a CDN
  // round trip for would mean paying for it again.
  const store = createQueueStore();
  store.addClips([card("https://medal.tv/clips/abc", { url: "https://cdn.medal.tv/abc.mp4" })]);
  store.markSaved("https://medal.tv/clips/abc", "abc.mp4", "t");

  assert.equal(store.stampSizes([{ link: "https://medal.tv/clips/abc", size: 900, probed: true }]).stamped, 1);
  assert.equal(store.getDone()[0].size, 900);
});

test("a clip held on the queue and in the record at once gets its size in both rows", () => {
  // "Download again" puts a saved clip back on the queue and deliberately leaves its record row where
  // it was, so one clip legitimately has two cards — the store's own doc on `markSaved` says so. A
  // size belongs to the clip, not to whichever row was found first: stamping only the queue card
  // leaves the record showing "still counting" beside a tile that already has the number.
  const store = createQueueStore();
  store.addClips([card("https://medal.tv/clips/abc", { url: "https://cdn.medal.tv/abc.mp4" })]);
  store.markSaved("https://medal.tv/clips/abc", "abc.mp4", "t");
  store.addClips([card("https://medal.tv/clips/abc", { url: "https://cdn.medal.tv/abc.mp4" })]); // "Download again"

  assert.equal(store.stampSizes([{ link: "https://medal.tv/clips/abc", size: 1200, probed: true }]).stamped, 2);
  assert.equal(store.get()[0].size, 1200, "the queue tile");
  assert.equal(store.getDone()[0].size, 1200, "and the record row");
});

test("a probed size of zero is stored, because it's an answer", () => {
  // "Asked the CDN, got nothing" is worth remembering — it's what stops the summary's "still
  // counting" sign coming back on every reload.
  const store = createQueueStore();
  store.addClips([card("https://medal.tv/c/1")]);

  assert.equal(store.stampSizes([{ link: "https://medal.tv/c/1", size: 0, probed: true }]).stamped, 1);
  assert.equal(store.get()[0].probed, true);
});

test("an unprobed zero is skipped, because it isn't an answer", () => {
  const store = createQueueStore();
  store.addClips([card("https://medal.tv/c/1", { size: 900, probed: true })]);

  assert.equal(store.stampSizes([{ link: "https://medal.tv/c/1", size: 0, probed: false }]).stamped, 0);
  assert.equal(store.get()[0].size, 900, "a clip that hasn't been asked about doesn't lose its size");
});

test("reporting the size the grid already has is not a change", () => {
  const store = createQueueStore();
  store.addClips([card("https://medal.tv/c/1", { size: 100, probed: true })]);
  assert.equal(store.stampSizes([{ link: "https://medal.tv/c/1", size: 100, probed: true }]).stamped, 0);
});

test("a size for a clip that isn't on the grid is ignored", () => {
  const store = createQueueStore();
  assert.equal(store.stampSizes([{ link: "https://medal.tv/c/ghost", size: 10, probed: true }]).stamped, 0);
});

test("a source-specific size update leaves other generations alone", () => {
  const store = createQueueStore();
  const link = "https://medal.tv/clips/abc";
  store.addClips([card(link, { url: "https://cdn.medal.tv/old.mp4" })]);
  store.markSaved(link, "old.mp4", "t");
  store.addClips([card(link, { url: "https://cdn.medal.tv/new.mp4" })]);
  const [queued] = store.get();
  const [recorded] = store.getDone();

  assert.equal(store.stampSizes([{ link, size: 123, probed: true }], queued).stamped, 1);
  assert.equal(queued.size, 123);
  assert.equal(recorded.size, 0, "a source-specific answer must not stamp the record's row");
});

test("a stale source cannot stamp a replacement card", () => {
  const store = createQueueStore();
  const link = "https://medal.tv/clips/abc";
  store.addClips([card(link)]);
  const [original] = store.get();
  store.removeClips([link]);
  store.addClips([card(link)]);

  assert.equal(store.stampSizes([{ link, size: 123, probed: true }], original).stamped, 0);
  assert.equal(store.get()[0].size, 0, "the fresh card is untouched");
});

// ---- clear ----

test("clearing empties the queue and leaves the done list, and twice is not an error", () => {
  const store = createQueueStore();
  store.addClips([card("https://medal.tv/clips/1"), card("https://medal.tv/clips/2")]);
  store.markSaved("https://medal.tv/clips/1", "1.mp4", "t");
  assert.equal(store.clearQueue(), true);
  assert.deepEqual(store.get(), []);
  // The record of what was written to disk outlives the queue it came from.
  assert.equal(store.getDone().length, 1);
  assert.equal(store.clearQueue(), false);
});

test("clearing the queue lets every clip on it be queued again, saved ones included", () => {
  const store = createQueueStore();
  store.addClips([card("https://medal.tv/clips/abc"), card("https://medal.tv/clips/xyz")]);
  store.markSaved("https://medal.tv/clips/abc", "abc.mp4", "t");
  // A saved clip is queued again by adding a card beside the record's row, not by moving the row.
  assert.equal(store.addClips([card("https://medal.tv/clips/abc")]).added, 1);
  assert.equal(store.getDone().length, 1, "the record's row stayed where it was");

  store.clearQueue();
  assert.equal(store.addClips([card("https://medal.tv/clips/xyz")]).added, 1);
  assert.equal(store.addClips([card("https://medal.tv/clips/abc")]).added, 1);
});

// ---- clearing the record ----
//
// "Clear done list" is the record's own clear. Two things are pinned here: that it actually frees the
// room (the cap counts both lists, so a record that only shrinks one row at a time eventually refuses
// every add), and that it leaves the queue alone — the queue is work in progress, and emptying the
// record of what finished says nothing about what's still waiting to download.

test("clearing the done list empties it, leaves the queue, and twice is not an error", () => {
  const store = createQueueStore();
  store.addClips([card("https://medal.tv/clips/1"), card("https://medal.tv/clips/2")]);
  store.markSaved("https://medal.tv/clips/1", "1.mp4", "t");
  assert.deepEqual(store.clearDone(), { cleared: true });
  assert.deepEqual(store.getDone(), []);
  // The queue is the work in progress; this button says nothing about it.
  assert.equal(store.get().length, 1);
  assert.deepEqual(store.clearDone(), { cleared: false });
});

test("adding a saved clip leaves its row in the record, and clearing the record empties it in bulk", () => {
  const store = createQueueStore();
  store.addClips([card("https://medal.tv/clips/abc")]);
  store.markSaved("https://medal.tv/clips/abc", "abc.mp4", "t");

  store.addClips([card("https://medal.tv/clips/abc")]);
  assert.equal(store.getDone().length, 1, "the row stayed in the record");
  assert.equal(store.get().length, 1, "and there's one queue card beside it");

  store.markSaved("https://medal.tv/clips/abc", "abc_2.mp4", "t");
  assert.equal(store.getDone().length, 2, "the second save grew a second row");
  store.clearDone();
  assert.equal(store.addClips([card("https://medal.tv/clips/abc")]).added, 1, "queueable either way");
});

test("removing a record row by its handle leaves the clip's other rows and its queue card alone", () => {
  // A row is removed by `doneId`, not by clip, so the record can hold several rows of one clip and the
  // user can delete exactly the one they're looking at.
  const store = createQueueStore();
  store.addClips([card("https://medal.tv/clips/abc"), card("https://medal.tv/clips/xyz")]);
  store.markSaved("https://medal.tv/clips/abc", "abc.mp4", "t");
  store.markSaved("https://medal.tv/clips/xyz", "xyz.mp4", "t");
  const [abcRow] = store.getDone();

  store.removeClips([], [abcRow.doneId]);
  assert.equal(store.getDone().length, 1);
  assert.equal(store.addClips([card("https://medal.tv/clips/abc")]).added, 1);
  assert.equal(store.getDone().length, 1, "nothing else moved — the removed row had no twin");

  store.clearDone();
  assert.equal(store.addClips([card("https://medal.tv/clips/xyz")]).added, 1);
});

test("clearing the done list frees the room the cap counts", () => {
  // The bug this is here for: the cap counts both lists, so a session that saved the whole ceiling
  // silently dropped every later add, and the only cure was restarting the server.
  const store = createQueueStore();
  store.addClips(Array.from({ length: MAX_CARDS }, (_, i) => card(`https://medal.tv/clips/c${i}`)));
  for (let i = 0; i < MAX_CARDS; i += 1) store.markSaved(`https://medal.tv/clips/c${i}`, `c${i}.mp4`, "t");
  assert.equal(store.getDone().length, MAX_CARDS);
  assert.equal(store.addClips([card("https://medal.tv/clips/new")]).added, 0, "no room left");

  store.clearDone();
  assert.equal(store.addClips([card("https://medal.tv/clips/new")]).added, 1, "the ceiling is the ceiling again");
});

test("clearing the record leaves a queued clip alone, and its own card still dedupes", () => {
  // "Download again" copies the clip onto the queue beside its row. Clearing the record after that
  // empties the row but not the queue, and the queued card is still the clip's one card — a clip
  // already on the queue is never owed a second one.
  const store = createQueueStore();
  store.addClips([card("https://medal.tv/clips/abc")]);
  store.markSaved("https://medal.tv/clips/abc", "abc.mp4", "t");
  store.addClips([card("https://medal.tv/clips/abc")], { at: "start" });
  assert.equal(store.addClips([card("https://medal.tv/clips/abc")]).added, 0, "still known while it's on the queue");

  store.clearDone();
  assert.equal(store.get().length, 1, "the queue the clip was copied onto is untouched");
  assert.equal(store.addClips([card("https://medal.tv/clips/abc")]).added, 0, "the queued card itself still dedupes");
});

// ---- the stale tab ----
//
// A tab that has been open a while holds an out of date picture of the grid, and it will write from
// it: a tick, a size report, an add of a clip it's had since before the server changed anything.
// None of those may undo what the server recorded in the meantime — a "Downloaded" mark a save
// stamped, or a disguised clip's url a link walk paid a whole clip page for. That's what this block
// pins, and it's the reason there is no whole-grid write to get wrong.

test("an add from a stale tab queues a saved clip again and leaves its record row alone", () => {
  const store = createQueueStore();
  store.addClips([card("https://medal.tv/clips/abc")]);
  store.markSaved("https://medal.tv/clips/abc", "abc.mp4", "2026-12-11T01:00:00.000Z");

  // The stale tab names the same clip, with no mark, because it left before the save finished. The
  // clip is queued again as a fresh card, and the record's row stays where it was — the clip is now in
  // both lists at once, which is exactly what it used to be forbidden from being.
  const { added } = store.addClips([card("https://medal.tv/clips/abc")]);
  assert.equal(added, 1);
  assert.equal(store.get().length, 1, "one queue card");
  assert.equal(store.getDone().length, 1, "and the record's row is still there");
  assert.equal(store.get()[0].savedAs, "", "the queue card isn't wearing the old save's name");
});

test("an add from a stale tab can't undo a resolved url", () => {
  const store = createQueueStore();
  store.addClips([card("https://medal.tv/clips/abc")]);
  store.stampUrl("https://medal.tv/clips/abc", "https://cdn.medal.tv/abc.mp4?auth=x");

  store.addClips([card("https://medal.tv/clips/abc")]);
  assert.equal(store.get()[0].url, "https://cdn.medal.tv/abc.mp4?auth=x");
});

test("a save and a walk agree with the page across the two spellings of a link", () => {
  // Stored under the page's short spelling, written to by the save's and the walk's long ones. Clip
  // id, not link string, is the match key for both.
  const store = createQueueStore();
  store.addClips([card("https://medal.tv/clips/abc")]);
  store.stampUrl("https://medal.tv/games/fifa/clips/abc", "https://cdn.medal.tv/abc.mp4");
  store.markSaved("https://medal.tv/games/fifa/clips/abc", "abc.mp4", "t");

  // Asked for again under the short spelling, the clip gets a fresh queue card seeded with the url the
  // walk paid for, and the record's row stays put.
  assert.equal(store.addClips([card("https://medal.tv/clips/abc")]).added, 1);
  assert.equal(store.getDone().length, 1, "the row stayed in the record");
  assert.equal(store.get()[0].savedAs, "", "the queue card isn't wearing the old save's name");
  assert.equal(store.get()[0].url, "https://cdn.medal.tv/abc.mp4", "but it did inherit the resolved url");
});

test("a tick from a stale tab can't undo a resolved url", () => {
  const store = createQueueStore();
  store.addClips([card("https://medal.tv/clips/abc")]);
  store.stampUrl("https://medal.tv/clips/abc", "https://cdn.medal.tv/abc.mp4");

  store.setSelection([{ link: "https://medal.tv/clips/abc", selected: false }]);
  const [one] = store.get();
  assert.equal(one.selected, false, "the tick it asked for did land");
  assert.equal(one.url, "https://cdn.medal.tv/abc.mp4");
});

test("a size report from a stale tab can't undo a url or a tick", () => {
  const store = createQueueStore();
  store.addClips([card("https://medal.tv/clips/abc", { size: 100, selected: false })]);
  store.stampUrl("https://medal.tv/clips/abc", "https://cdn.medal.tv/abc.mp4");

  store.stampSizes([{ link: "https://medal.tv/clips/abc", size: 250, probed: true }]);
  const [one] = store.get();
  assert.equal(one.size, 250, "the size it asked to write did land");
  assert.equal(one.url, "https://cdn.medal.tv/abc.mp4");
  assert.equal(one.selected, false);
});

test("a stale tab's remove only removes the clip it names", () => {
  // The whole reason a grid write had to be replaced: a page sending "this is the grid" deletes every
  // clip another tab added in the meantime, because the server can't tell "removed" from "hasn't
  // heard yet".
  const store = createQueueStore();
  store.addClips([card("https://medal.tv/c/mine")]);
  store.addClips([card("https://medal.tv/c/theirs")]);

  store.removeClips(["https://medal.tv/c/mine"]);
  assert.deepEqual(links(store), ["https://medal.tv/c/theirs"], "the other tab's clip is untouched");
});

test("a stale tab can't grow the grid past the cap by re-adding what's already there", () => {
  const store = createQueueStore();
  store.addClips(Array.from({ length: MAX_CARDS }, (_, i) => card(`https://medal.tv/c/${i}`)));

  const { added, dropped } = store.addClips(Array.from({ length: 10 }, (_, i) => card(`https://medal.tv/c/${i}`)));
  assert.equal(added, 0);
  assert.equal(dropped, 0, "nothing was new, so nothing was refused — and nothing was lost");
  assert.equal(store.get().length, MAX_CARDS);
});

// ---- markSaved ----

test("a saved clip leaves the queue and lands in the done list", () => {
  const store = createQueueStore();
  store.addClips([card("https://medal.tv/games/rl/clips/abc", { title: "Goal" }), card("https://medal.tv/clips/next")]);

  const moved = store.markSaved("https://medal.tv/clips/abc", "Goal.mp4", "2026-12-11T01:00:00.000Z");
  assert.equal(moved.link, "https://medal.tv/games/rl/clips/abc", "the caller gets the card it moved");
  assert.deepEqual(links(store), ["https://medal.tv/clips/next"], "the queue is what's left");
  assert.deepEqual(
    [store.getDone()[0].savedAs, store.getDone()[0].savedAt],
    ["Goal.mp4", "2026-12-11T01:00:00.000Z"],
    "the name the server wrote is recorded on the done card",
  );
});

test("marking saved matches by clip id, so the two spellings of a link agree", () => {
  // The queue holds the /games/… spelling; the save reports the bare /clips/… one. Both key to the
  // same clip, and matching by id is the whole point — matching by link string would miss.
  const store = createQueueStore();
  store.addClips([card("https://medal.tv/games/rl/clips/abc")]);

  assert.ok(store.markSaved("https://medal.tv/clips/abc", "a.mp4", "t"));
  assert.equal(store.getDone()[0].link, "https://medal.tv/games/rl/clips/abc");
});

test("a clip removed from the queue while the batch ran is ignored", () => {
  // The user can unclip a card mid-batch. A clip they've thrown away is not this server's to put back,
  // so no card appears even though the file it wrote is on disk.
  const store = createQueueStore();
  store.addClips([card("https://medal.tv/clips/keep")]);

  assert.equal(store.markSaved("https://medal.tv/clips/gone", "x.mp4", "t"), null);
  assert.deepEqual(store.getDone(), []);
  assert.equal(store.get()[0].savedAs, "", "the untouched card stays untouched");

  // And the clip is nothing to the store by then, so asking for it again is a plain new add.
  assert.equal(store.addClips([card("https://medal.tv/clips/gone")]).added, 1);
});

test("marking a link with no clip id does nothing", () => {
  const store = createQueueStore();
  store.addClips([card("https://medal.tv/u/exampleuser")]);
  assert.equal(store.markSaved("https://medal.tv/u/exampleuser", "x.mp4", "t"), null);
});

test("a saved clip can be queued again, and saving it a second time grows a second row", () => {
  // The rule this pins is the whole point of the change: a clip the record holds is not a clip the
  // user has lost, and re-asking for it doesn't erase the row it already had. The next save writes a
  // second row with a new name, so the record shows every save this session made, not just the last.
  const store = createQueueStore();
  store.addClips([card("https://medal.tv/clips/abc")]);
  store.markSaved("https://medal.tv/clips/abc", "abc.mp4", "2026-12-11T01:00:00.000Z");

  assert.equal(store.addClips([card("https://medal.tv/clips/abc")]).added, 1);
  assert.equal(store.getDone().length, 1, "the first row is still there while the clip is queued again");
  store.markSaved("https://medal.tv/clips/abc", "abc_2.mp4", "2026-12-11T02:00:00.000Z");
  assert.equal(store.getDone().length, 2, "two rows, one a clip");
  assert.deepEqual(store.getDone().map((c) => c.savedAs), ["abc.mp4", "abc_2.mp4"], "oldest save first");
  const [first, second] = store.getDone();
  assert.notEqual(first.doneId, second.doneId, "and each row has its own handle");
});

// ---- markFailed ----

test("a failed clip is marked where it sits, in the queue", () => {
  // "Retry" is pressing Download again, so a failure has to leave the clip in the queue *and* say it
  // failed — otherwise a reload shows it as just another clip nobody has tried.
  const store = createQueueStore();
  store.addClips([card("https://medal.tv/clips/aaa"), card("https://medal.tv/clips/bbb")]);

  assert.equal(store.markFailed("https://medal.tv/clips/aaa", "Couldn't find a video link.", "2026-12-11T01:00:00.000Z"), 1);
  const [one, other] = store.get();
  assert.equal(one.failed, true);
  assert.equal(one.failedAt, "2026-12-11T01:00:00.000Z");
  assert.equal(one.failedMessage, "Couldn't find a video link.");
  assert.equal(other.failed, false, "the clip that didn't fail isn't marked");
});

test("marking failed matches by clip id, so the two spellings of a link agree", () => {
  const store = createQueueStore();
  store.addClips([card("https://medal.tv/games/rl/clips/aaa")]);

  assert.equal(store.markFailed("https://medal.tv/clips/aaa", "boom", "t"), 1);
  assert.equal(store.get()[0].failed, true);
});

test("marking a clip that isn't in the queue is ignored", () => {
  // A save can name a clip the user removed while the batch ran, and a done clip can't fail again.
  const store = createQueueStore();
  store.addClips([card("https://medal.tv/clips/aaa")]);
  store.markSaved("https://medal.tv/clips/aaa", "aaa.mp4", "t");

  assert.equal(store.markFailed("https://medal.tv/clips/aaa", "boom", "t"), 0);
  assert.equal(store.markFailed("https://medal.tv/clips/gone", "boom", "t"), 0);
  assert.equal(store.getDone()[0].failed, false, "a saved clip keeps no failure mark");
});

test("marking a link with no clip id does nothing", () => {
  const store = createQueueStore();
  store.addClips([card("https://medal.tv/u/exampleuser")]);
  assert.equal(store.markFailed("https://medal.tv/u/exampleuser", "boom", "t"), 0);
});

test("saving a clip clears its failure mark", () => {
  // The usual shape of a retry: it failed, the user pressed Download again, and it worked. A "failed"
  // badge sitting beside a saved clip would be a verdict on a batch that has since been undone.
  const store = createQueueStore();
  store.addClips([card("https://medal.tv/clips/aaa")]);
  store.markFailed("https://medal.tv/clips/aaa", "boom", "t");

  store.markSaved("https://medal.tv/clips/aaa", "aaa.mp4", "t");
  const [saved] = store.getDone();
  assert.equal(saved.savedAs, "aaa.mp4");
  assert.equal(saved.failed, false);
  assert.equal(saved.failedAt, "");
  assert.equal(saved.failedMessage, "");
});

test("a saved clip queued again comes back with no failure mark", () => {
  // The usual shape of a retry: it failed, saved, and the user asked for it again. The fresh queue
  // card is new, so it carries none of the old failure — a "failed" badge on a card nobody has
  // re-attempted yet is a verdict on a batch that hasn't run.
  const store = createQueueStore();
  store.addClips([card("https://medal.tv/clips/aaa")]);
  store.markFailed("https://medal.tv/clips/aaa", "boom", "t");
  store.markSaved("https://medal.tv/clips/aaa", "aaa.mp4", "t");
  store.addClips([card("https://medal.tv/clips/aaa")], { at: "start" });

  const [queued] = store.get();
  assert.equal(queued.failed, false, "it's a fresh card to be tried again, not still failed");
});

// ---- "Download again" is an add ----
//
// "Download again" is no longer its own operation: the page names the clip in an `add`, so these pin
// the behaviour the button now relies on — the clip is *copied* onto the queue, its record row stays,
// and pressing it on one of several rows touches none of them.

test("downloading a done clip again copies it onto the queue and leaves its row", () => {
  const store = createQueueStore();
  store.addClips([card("https://medal.tv/clips/old"), card("https://medal.tv/clips/abc")]);
  store.markSaved("https://medal.tv/clips/abc", "abc.mp4", "t");

  const { cards, added } = store.addClips([card("https://medal.tv/clips/abc")], { at: "start" });
  assert.equal(added, 1, "the clip is queued again");
  assert.equal(store.getDone().length, 1, "its row stays in the record");
  assert.deepEqual(cards.map((c) => c.link), ["https://medal.tv/clips/abc", "https://medal.tv/clips/old"], "it joins the newest clips");
});

test("downloading a done clip again matches by clip, so either spelling of the link works", () => {
  const store = createQueueStore();
  store.addClips([card("https://medal.tv/games/rl/clips/abc")]);
  store.markSaved("https://medal.tv/games/rl/clips/abc", "abc.mp4", "t");

  assert.equal(store.addClips([card("https://medal.tv/clips/abc")], { at: "start" }).added, 1);
  assert.equal(store.get().length, 1);
});

test("downloading a done clip again copies it and leaves every row the clip holds", () => {
  // The same clip can hold several rows, and "Download again" is pressed on one of them. It's an add,
  // so it copies the clip onto the queue and touches none of the rows — a row is the record of a save
  // that already happened, and asking for another copy says nothing about it.
  const store = createQueueStore();
  store.addClips([card("https://medal.tv/clips/abc")]);
  store.markSaved("https://medal.tv/clips/abc", "abc.mp4", "t");
  store.addClips([card("https://medal.tv/clips/abc")]);
  store.markSaved("https://medal.tv/clips/abc", "abc_2.mp4", "t");

  store.addClips([card("https://medal.tv/clips/abc")], { at: "start" });
  assert.deepEqual(store.getDone().map((c) => c.savedAs), ["abc.mp4", "abc_2.mp4"], "both rows stay in the record");
  assert.equal(store.get()[0].savedAs, "", "the fresh queue card carries no save mark");
});

test("downloading a clip that's already queued is a no-op", () => {
  // The add dedupes against the queue, so pressing "Download again" twice, or once on a clip that's
  // already waiting, can't produce a second tile.
  const store = createQueueStore();
  store.addClips([card("https://medal.tv/clips/abc")]);
  store.markSaved("https://medal.tv/clips/abc", "abc.mp4", "t");
  store.addClips([card("https://medal.tv/clips/abc")], { at: "start" });

  assert.equal(store.addClips([card("https://medal.tv/clips/abc")], { at: "start" }).added, 0);
  assert.equal(store.get().length, 1, "and the queue is untouched");
});

// ---- stampUrl ----

test("stamping a clip's url fills a card that had none", () => {
  const store = createQueueStore();
  store.addClips([card("https://medal.tv/games/rl/clips/abc", { url: "" })]);

  const stamped = store.stampUrl("https://medal.tv/clips/abc", "https://cdn.medal.tv/abc.mp4?auth=x");
  assert.equal(stamped, 1);
  assert.equal(store.get()[0].url, "https://cdn.medal.tv/abc.mp4?auth=x");
});

test("stamping matches by clip id, so the two spellings of a link agree", () => {
  const store = createQueueStore();
  store.addClips([card("https://medal.tv/games/rl/clips/abc")]);

  assert.equal(store.stampUrl("https://medal.tv/clips/abc", "https://cdn.medal.tv/abc.mp4"), 1);
  assert.equal(store.get()[0].url, "https://cdn.medal.tv/abc.mp4");
});

test("stamping never overwrites a url the card already has", () => {
  // A page that has since learned a fresher (or any) url wins; the job only fills blanks.
  const store = createQueueStore();
  store.addClips([card("https://medal.tv/clips/abc", { url: "https://cdn.medal.tv/fresh.mp4" })]);

  assert.equal(store.stampUrl("https://medal.tv/clips/abc", "https://cdn.medal.tv/stale.mp4"), 0);
  assert.equal(store.get()[0].url, "https://cdn.medal.tv/fresh.mp4");
});

test("stamping an empty url does nothing", () => {
  // Medal refusing a clip is a `linkFailed` verdict, not a blank to stamp.
  const store = createQueueStore();
  store.addClips([card("https://medal.tv/clips/abc")]);
  assert.equal(store.stampUrl("https://medal.tv/clips/abc", ""), 0);
  assert.equal(store.get()[0].url, "");
});

// ---- nothing is written to disk ----

test("a new store starts empty, which is what a restart means", () => {
  // The queue and the done list are process memory. A restart costs the user a re-fetch
  // — one request for a profile — and buys back the whole file, atomic-write, corrupt-rescue and
  // shutdown-flush side of the store. This test is the whole of the persistence contract.
  const first = createQueueStore();
  first.addClips([card("https://medal.tv/clips/abc")]);
  first.markSaved("https://medal.tv/clips/abc", "abc.mp4", "t");
  first.addClips([card("https://medal.tv/clips/def")]);

  const afterRestart = createQueueStore();
  assert.deepEqual(afterRestart.get(), []);
  assert.deepEqual(afterRestart.getDone(), []);
  // ...and with both lists gone, the same clip is simply new again.
  assert.equal(afterRestart.addClips([card("https://medal.tv/clips/abc")]).added, 1);
});

// ---- The refusal mark ----

test("stamping a refusal records the verdict and its time", () => {
  const store = createQueueStore();
  store.addClips([card("https://medal.tv/clips/abc")]);

  assert.equal(store.stampLinkFailed("https://medal.tv/clips/abc", "2026-03-01T12:00:00.000Z"), 1);
  const [saved] = store.get();
  assert.equal(saved.linkFailed, true);
  assert.equal(saved.linkFailedAt, "2026-03-01T12:00:00.000Z");
  assert.equal(saved.url, "", "a refusal is a verdict, not a blank url to be mistaken for one");
});

test("a refusal never overwrites a url the card already has", () => {
  // A refusal arriving after a url is a stale answer from a walk that started before the url landed.
  // Writing it would mark a perfectly downloadable clip "unavailable".
  const store = createQueueStore();
  store.addClips([card("https://medal.tv/clips/abc", { url: "https://cdn.medal.tv/abc.mp4" })]);

  assert.equal(store.stampLinkFailed("https://medal.tv/clips/abc", "2026-03-01T12:00:00.000Z"), 0);
  assert.equal(store.get()[0].linkFailed, false);
});

test("stamping a refusal on a clip that isn't on the grid is ignored", () => {
  const store = createQueueStore();
  store.addClips([card("https://medal.tv/clips/keep")]);
  assert.equal(store.stampLinkFailed("https://medal.tv/clips/gone", "2026-03-01T12:00:00.000Z"), 0);
  assert.equal(store.get()[0].linkFailed, false);
});

test("a url clears a standing refusal", () => {
  // The pair has to move together: a card holding a real url *and* `linkFailed` reads as permanently
  // unavailable to the page, and the clip would never be sized or saved.
  const store = createQueueStore();
  store.addClips([card("https://medal.tv/clips/abc")]);
  store.stampLinkFailed("https://medal.tv/clips/abc", "2026-03-01T12:00:00.000Z");

  assert.equal(store.stampUrl("https://medal.tv/clips/abc", "https://cdn.medal.tv/abc.mp4"), 1);
  const [saved] = store.get();
  assert.equal(saved.url, "https://cdn.medal.tv/abc.mp4");
  assert.equal(saved.linkFailed, false, "the verdict is withdrawn the moment the file is known");
  assert.equal(saved.linkFailedAt, "");
});

test("clearing a refusal is what the user's \"ask again\" does", () => {
  const store = createQueueStore();
  store.addClips([card("https://medal.tv/clips/abc"), card("https://medal.tv/clips/def")]);
  store.stampLinkFailed("https://medal.tv/clips/abc", "2026-03-01T12:00:00.000Z");
  store.stampLinkFailed("https://medal.tv/clips/def", "2026-03-01T12:00:00.000Z");

  // Only the clip the user asked about. Clearing them all would re-pay for every refusal the grid has
  // ever been given, which is the exact cost the wait exists to avoid.
  assert.equal(store.clearLinkFailed(["https://medal.tv/clips/abc"]), 1);
  const [one, other] = store.get();
  assert.equal(one.linkFailed, false);
  assert.equal(one.linkFailedAt, "");
  assert.equal(other.linkFailed, true, "the rest are still inside the wait");
});

test("clearing leaves a card that has a url alone", () => {
  const store = createQueueStore();
  store.addClips([card("https://medal.tv/clips/abc", { url: "https://cdn.medal.tv/abc.mp4" })]);
  assert.equal(store.clearLinkFailed(["https://medal.tv/clips/abc"]), 0);
});

test("an add carries the refusal the page sent it", () => {
  // A clip that arrives already refused — a paste whose link the page resolved on the way in — keeps
  // the verdict rather than being stored as a clip nobody has asked about.
  const store = createQueueStore();
  const { cards } = store.addClips([card("https://medal.tv/clips/abc", { linkFailed: true, linkFailedAt: "2026-03-01T12:00:00.000Z" })]);
  assert.equal(cards[0].linkFailed, true);
  assert.equal(cards[0].linkFailedAt, "2026-03-01T12:00:00.000Z");
});

// ---- linkStateById ----

test("the walk is told what the grid already knows about its links", () => {
  const store = createQueueStore();
  store.addClips([
    card("https://medal.tv/clips/resolved", { url: "https://cdn.medal.tv/a.mp4" }),
    card("https://medal.tv/clips/refused", { linkFailed: true, linkFailedAt: "2026-03-01T12:00:00.000Z" }),
    card("https://medal.tv/clips/unknown"),
  ]);

  const known = store.linkStateById([
    "https://medal.tv/clips/resolved",
    "https://medal.tv/games/rl/clips/refused",
    "https://medal.tv/clips/unknown",
    "https://medal.tv/clips/not-on-the-grid",
  ]);

  assert.deepEqual([...known.keys()].sort(), ["refused", "resolved", "unknown"], "only clips on the grid are reported");
  assert.equal(known.get("resolved").url, "https://cdn.medal.tv/a.mp4");
  assert.equal(known.get("refused").linkFailed, true);
  assert.equal(known.get("refused").linkFailedAt, "2026-03-01T12:00:00.000Z");
  assert.equal(known.get("unknown").linkFailed, false);
  // A card with a url that was never measured has to be told apart from one that was, so the add job
  // can re-size the first and leave the second alone.
  assert.equal(known.get("resolved").probed, false);
  assert.equal(known.get("resolved").size, 0);
});

test("what the walk is handed is a copy, not the card itself", () => {
  // A caller that kept a live reference could write through it and bypass everything in this file that
  // keeps the grid and the disk in step.
  const store = createQueueStore();
  store.addClips([card("https://medal.tv/clips/abc")]);

  const known = store.linkStateById(["https://medal.tv/clips/abc"]);
  known.get("abc").url = "https://cdn.medal.tv/injected.mp4";
  assert.equal(store.get()[0].url, "", "the grid never saw the write");
});

test("the walk uses the queue's fresh card over the record's row", () => {
  const store = createQueueStore();
  const link = "https://medal.tv/clips/abc";
  store.addClips([card(link, { url: "https://cdn.medal.tv/old.mp4", title: "old" })]);
  store.markSaved(link, "old.mp4", "2026-01-01T00:00:00.000Z");
  store.addClips([card(link, { url: "https://cdn.medal.tv/new.mp4", title: "again" })]);

  const known = store.linkStateById([link]);
  assert.equal(known.get("abc").url, "https://cdn.medal.tv/new.mp4");
});

// ---- downloadCards ----

test("the cards a batch is asked for come back in the order it asked", () => {
  // The batch numbers its clips by position and the page matches a row to its own byte count by that
  // number, so the order the caller asked in is the order it gets back.
  const store = createQueueStore();
  store.addClips([card("https://medal.tv/clips/one"), card("https://medal.tv/clips/two"), card("https://medal.tv/clips/three")]);

  const { cards, missing } = store.downloadCards(["https://medal.tv/clips/three", "https://medal.tv/clips/one"]);
  assert.deepEqual(cards.map((c) => c.link), ["https://medal.tv/clips/three", "https://medal.tv/clips/one"]);
  assert.deepEqual(missing, []);
});

test("every link asked for is answered, so nothing shifts onto the wrong row", () => {
  // A card dropped in silence would move every clip after it onto the next row's byte count, so the
  // answer is total: cards plus missing is exactly what was asked, one entry each.
  const store = createQueueStore();
  store.addClips([card("https://medal.tv/clips/one")]);

  const { cards, missing } = store.downloadCards(["https://medal.tv/clips/one", "https://medal.tv/clips/gone", null, 5]);
  assert.equal(cards.length, 1);
  assert.deepEqual(missing, ["https://medal.tv/clips/gone", null, 5]);
});

test("any spelling of a link finds the clip", () => {
  const store = createQueueStore();
  store.addClips([card("https://medal.tv/games/rl/clips/abc")]);

  const { cards } = store.downloadCards(["https://medal.tv/clips/abc?utm_source=x"]);
  assert.deepEqual(cards.map((c) => c.link), ["https://medal.tv/games/rl/clips/abc"]);
});

test("the queue's fresh card wins over the record's row", () => {
  // A clip asked for again after saving has a fresh card on the queue beside its old row, and the
  // fresh one is the clip being downloaded.
  const store = createQueueStore();
  store.addClips([card("https://medal.tv/clips/abc", { url: "https://cdn.medal.tv/old.mp4", title: "old" })]);
  store.markSaved("https://medal.tv/clips/abc", "abc.mp4", "2026-01-01T00:00:00.000Z");
  store.addClips([card("https://medal.tv/clips/abc", { url: "https://cdn.medal.tv/new.mp4", title: "again" })]);

  const { cards } = store.downloadCards(["https://medal.tv/clips/abc"]);
  assert.equal(cards.length, 1, "one clip, one card");
  assert.equal(cards[0].title, "again");
  assert.equal(cards[0].url, "https://cdn.medal.tv/new.mp4");
});

test("an old batch cannot mark a newly requeued card", () => {
  const store = createQueueStore();
  const link = "https://medal.tv/clips/abc";
  store.addClips([card(link)]);
  const { cards: [batchCard] } = store.downloadCards([link]);
  store.removeClips([link], []);
  store.addClips([card(link)]);

  assert.equal(store.markSaved(link, "old.mp4", "t", batchCard), null);
  assert.equal(store.markFailed(link, "old failure", "t", batchCard), 0);
  assert.equal(store.get()[0].failed, false, "the fresh retry card is untouched");
  assert.equal(store.getDone().length, 0, "the old batch cannot resurrect a card");
});

test("a done-list-only batch save records a new row", () => {
  const store = createQueueStore();
  const link = "https://medal.tv/clips/abc";
  store.addClips([card(link)]);
  store.markSaved(link, "old.mp4", "t1");
  const { cards: [batchCard] } = store.downloadCards([link]);

  const saved = store.markSaved(link, "new.mp4", "t2", batchCard);
  assert.ok(saved, "the new file is recorded even though there is no queue card");
  assert.equal(store.getDone().length, 2);
  assert.deepEqual(store.getDone().map((card) => card.savedAs), ["old.mp4", "new.mp4"]);
  assert.notEqual(store.getDone()[0].doneId, store.getDone()[1].doneId);
});

test("an old lookup cannot stamp a newly requeued card", () => {
  const store = createQueueStore();
  const link = "https://medal.tv/clips/abc";
  store.addClips([card(link)]);
  const original = store.get()[0];
  const state = store.linkStateById([link]).get("abc");
  store.removeClips([link], []);
  store.addClips([card(link)]);

  assert.equal(store.stampLinkFailed(link, "t", original), 0);
  assert.equal(store.stampUrl(link, "https://cdn.medal.tv/old.mp4", original), 0);
  assert.equal(store.get()[0].linkFailed, false);
  assert.equal(store.get()[0].url, "");
  assert.equal(state.source, original, "the lookup carries its originating card for this guard");
});

test("what a batch is handed is a copy, not the card itself", () => {
  // The job holds its work list for the whole save; a write through it would rewrite the grid behind
  // every operation in this file.
  const store = createQueueStore();
  store.addClips([card("https://medal.tv/clips/abc", { url: "" })]);

  const { cards } = store.downloadCards(["https://medal.tv/clips/abc"]);
  cards[0].url = "https://cdn.medal.tv/injected.mp4";
  assert.equal(store.get()[0].url, "", "the grid never saw the write");
});

test("an invalid size answer is not settled", () => {
  const store = createQueueStore();
  const link = "https://medal.tv/clips/abc";
  store.addClips([card(link)]);
  assert.equal(store.stampSizes([{ link, size: Infinity, probed: true }]).stamped, 0);
  assert.equal(store.get()[0].probed, false);
});

test("server stamps enforce field and serialized limits", () => {
  const store = createQueueStore();
  const link = "https://medal.tv/clips/abc";
  store.addClips([card(link)]);
  assert.equal(store.stampUrl(link, `https://cdn.medal.tv/${"a".repeat(3000)}`), 0);
  store.markFailed(link, "x".repeat(10_000), "t");
  const stored = store.get()[0];
  assert.equal(stored.url, "");
  assert.equal(stored.failedMessage.length, 200);
  assert.ok(Buffer.byteLength(JSON.stringify(stored)) <= MAX_CARD_BYTES);
});

test("a done-list-only save cannot exceed the combined cap", () => {
  const store = createQueueStore();
  for (let i = 0; i < MAX_CARDS; i += 1) {
    const link = `https://medal.tv/clips/${i}`;
    store.addClips([card(link, { url: `https://cdn.medal.tv/${i}.mp4` })]);
    store.markSaved(link, `${i}.mp4`, "t");
  }
  const [copy] = store.downloadCards(["https://medal.tv/clips/0"]).cards;
  assert.throws(
    () => store.markSaved("https://medal.tv/clips/0", "new.mp4", "t", copy),
    (error) => error.code === "QUEUE_FULL",
  );
  assert.equal(store.getDone().length, MAX_CARDS);
});
