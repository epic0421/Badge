import { test } from "node:test";
import assert from "node:assert/strict";

import { createCollectionSync, cardForClip, markSaved, mergeStoredCards } from "../../public/js/app/collection.js";
import { state } from "../../public/js/app/state.js";

// The write scheduler is the part of the collection code that can actually be wrong in a way you'd
// notice: push too eagerly and a scrape uploads a thousand times, push too lazily and a reload loses
// every link paid for since the last write, and get the unload diff wrong and a refresh quietly
// resurrects clips the user deleted.
//
// It's also the first piece that's importable without a page — it takes its collaborators (the tab
// bridge, the status line, whether a save owns the grid) as arguments, so a test can be the page.
//
// Mock timers stand in for the clock: the debounce and the max-wait floor are both about *time*, and
// waiting four hundred milliseconds at a time would make the suite slow for no reason. `Date` is
// mocked alongside `setTimeout` because the max-wait compares `Date.now()` readings, and a real clock
// advancing past a fake one would make the floor never trip.

const clip = (over = {}) => ({
  link: "https://medal.tv/clip/1",
  url: "https://cdn/1.mp4",
  title: "Clip",
  game: "Game",
  username: "someone",
  thumbnail: "",
  date: null,
  sizeBytes: 1000,
  selected: true,
  ...over,
});

/** Stands in for `fetch`, recording every request the scheduler makes. */
function stubFetch({ respond = () => ({ ok: true, json: async () => ({ clips: [] }) }) } = {}) {
  const calls = [];
  const previous = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    const call = { url, method: options.method ?? "GET", keepalive: options.keepalive === true, body: options.body ? JSON.parse(options.body) : null };
    calls.push(call);
    return respond(call, calls.length);
  };
  return {
    calls,
    restore: () => {
      globalThis.fetch = previous;
    },
  };
}

/** Lets every promise the mocked timers just kicked off settle. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

function harness(clips = [], options = {}) {
  state.clips = clips;
  const announced = [];
  const statuses = [];
  let locked = false;
  const sync = createCollectionSync({
    announce: () => announced.push("collection"),
    setStatus: (text) => statuses.push(text),
    isLocked: () => locked,
    ...options,
  });
  return {
    sync,
    announced,
    statuses,
    lock: () => {
      locked = true;
    },
    unlock: () => {
      locked = false;
    },
  };
}

test("a run of changes is one write, not one per change", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const http = stubFetch();
  t.after(http.restore);
  const { sync } = harness([clip()]);

  // A profile scrape adds a page at a time; this is a dozen of them inside one quiet gap.
  for (let page = 0; page < 12; page++) sync.schedulePush();
  t.mock.timers.tick(399);
  assert.equal(http.calls.length, 0, "nothing goes out before the debounce has run out");

  t.mock.timers.tick(1);
  await settle();
  assert.equal(http.calls.length, 1, "one write per quiet gap");
  assert.equal(http.calls[0].method, "PUT");
});

test("a change that keeps arriving still gets written, rather than waiting for a gap", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const http = stubFetch();
  t.after(http.restore);
  const { sync } = harness([clip()]);

  // A link walk resolves a link every 300ms for a minute. A debounce alone would be reset every time
  // and persist nothing until the pass ended — so a reload would re-pay for every link so far.
  for (let step = 0; step < 20; step++) {
    t.mock.timers.tick(300);
    sync.schedulePush();
    await settle();
  }
  assert.ok(
    http.calls.length >= 1,
    `a stream of changes must be written as it goes, not only at the end (wrote ${http.calls.length})`,
  );
});

test("nothing is written while a save owns the grid", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const http = stubFetch();
  t.after(http.restore);
  const { sync, lock } = harness([clip()]);

  lock();
  sync.schedulePush();
  t.mock.timers.tick(10_000);
  await settle();
  assert.equal(http.calls.length, 0, "the batch's work list must not overwrite the user's collection");
});

test("painting the stored grid doesn't write it back", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const http = stubFetch();
  t.after(http.restore);
  const { sync } = harness([clip()]);

  sync.setAdopting(true);
  sync.schedulePush();
  t.mock.timers.tick(10_000);
  await settle();
  assert.equal(http.calls.length, 0);
});

test("a refused write is reported, retried a bounded number of times, then left alone", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const http = stubFetch({ respond: () => ({ ok: false, status: 413, json: async () => ({}) }) });
  t.after(http.restore);
  const { sync, statuses } = harness([clip()]);

  sync.schedulePush();
  for (let round = 0; round < 12; round++) {
    t.mock.timers.tick(10_000);
    await settle();
  }

  assert.equal(http.calls.length, 4, "one attempt plus three retries — a server refusing the body keeps refusing it");
  assert.match(statuses[0], /HTTP 413/, "and the user is told, rather than losing the grid in silence");
});

test("an unreachable server is reported differently from a refusing one", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const http = stubFetch({
    respond: () => {
      throw new TypeError("fetch failed");
    },
  });
  t.after(http.restore);
  const { sync, statuses } = harness([clip()]);

  sync.schedulePush();
  t.mock.timers.tick(500);
  await settle();
  assert.match(statuses[0], /Can't reach the server/);
});

test("a successful write tells the other tabs", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const http = stubFetch();
  t.after(http.restore);
  const { sync, announced } = harness([clip()]);

  sync.schedulePush();
  t.mock.timers.tick(500);
  await settle();
  assert.deepEqual(announced, ["collection"]);
});

test("a tick goes up on its own, without the grid", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const http = stubFetch();
  t.after(http.restore);
  const target = clip({ link: "https://medal.tv/clip/9", selected: false });
  const { sync } = harness([clip(), target]);

  await sync.persistSelection([target]);
  assert.equal(http.calls.length, 1);
  assert.equal(http.calls[0].method, "PATCH");
  assert.deepEqual(http.calls[0].body.updates, [{ link: "https://medal.tv/clip/9", selected: false }]);
});

test("a tick the server has no grid for puts the whole grid back up", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const http = stubFetch({ respond: () => ({ ok: true, status: 404, json: async () => ({}) }) });
  t.after(http.restore);
  const { sync } = harness([clip()]);

  // 404 is the client's signal for "the collection is gone" — a restart, or the entry aged out.
  await sync.persistSelection([state.clips[0]]);
  assert.equal(http.calls[0].method, "PATCH");

  t.mock.timers.tick(500);
  await settle();
  assert.equal(http.calls[1].method, "PUT", "otherwise the tick silently vanishes");
});

test("the write a page makes as it goes away is only what the server doesn't have", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const http = stubFetch();
  t.after(http.restore);
  const kept = clip({ link: "https://medal.tv/clip/kept" });
  const grown = clip({ link: "https://medal.tv/clip/grown", sizeBytes: 0 });
  const { sync } = harness([kept, grown]);

  // The grid as it stood when the server last heard about it: both clips present, `grown` still
  // unsized. That's what a completed push records.
  sync.markPushed([kept, grown].map(cardForClip));
  // …and then a size landed for one of them.
  grown.sizeBytes = 5_000_000;

  await sync.flushOnLeave();
  assert.equal(http.calls.length, 1);
  assert.equal(http.calls[0].method, "PATCH", "a five-thousand card grid can't survive a page going away");
  assert.deepEqual(http.calls[0].body.cards.map((card) => card.url), ["https://cdn/1.mp4"]);
  assert.equal(http.calls[0].body.cards[0].size, 5_000_000);
  assert.equal(http.calls[0].keepalive, true, "and it has to be asked to outlive the page");
});

test("a grid that lost a clip goes up whole, because a patch can't remove one", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const http = stubFetch();
  t.after(http.restore);
  const a = clip({ link: "https://medal.tv/clip/a" });
  const b = clip({ link: "https://medal.tv/clip/b" });
  const { sync } = harness([a]);

  sync.markPushed([a, b].map(cardForClip));
  await sync.flushOnLeave();

  assert.equal(http.calls[0].method, "PUT", "the smaller answer would leave the deleted clip on the server");
});

test("swapping one clip for another still goes up whole", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const http = stubFetch();
  t.after(http.restore);
  const gone = clip({ link: "https://medal.tv/clip/gone" });
  const fresh = clip({ link: "https://medal.tv/clip/fresh" });
  const { sync } = harness([fresh]);

  // Same card count on both sides, so a count comparison would call this unchanged — and the patch
  // that follows would leave `gone` on the server forever.
  sync.markPushed([gone].map(cardForClip));
  await sync.flushOnLeave();

  assert.equal(http.calls[0].method, "PUT");
});

test("a tick that already reached the server isn't sent again on the way out", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const http = stubFetch();
  t.after(http.restore);
  const target = clip({ link: "https://medal.tv/clip/ticked", selected: false });
  const { sync } = harness([target]);

  sync.markPushed([target].map(cardForClip));
  target.selected = false;
  await sync.persistSelection([target]);
  http.calls.length = 0;

  await sync.flushOnLeave();
  assert.deepEqual(http.calls, [], "otherwise every clip ticked during a session is re-sent on every reload");
});

test("nothing at all is sent on the way out when the server is already up to date", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const http = stubFetch();
  t.after(http.restore);
  const { sync } = harness([clip()]);

  sync.markPushed();
  await sync.flushOnLeave();
  assert.deepEqual(http.calls, []);
});

test("a size that lands during a write is still sent afterwards", async (t) => {
  // The write is a snapshot: the request carries the grid as it was when it left, and the reply lands
  // a round trip later. Recording the *live* grid when the reply arrives (the old `markPushed()`)
  // credited the server with a size that arrived mid-write and was never in the request — so it was
  // marked saved, never re-sent, and lost on reload. Only the cards that were sent may be recorded.
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const http = stubFetch({
    // Hold the first write open so the test can change the grid mid-flight; answer the rest normally.
    respond: (_call, nth) =>
      nth === 1
        ? new Promise((resolve) => {
            http.hold = () => resolve({ ok: true, json: async () => ({ clips: [] }) });
          })
        : { ok: true, json: async () => ({ clips: [] }) },
  });
  t.after(http.restore);
  const a = clip({ link: "https://medal.tv/clip/a", sizeBytes: 0 });
  const b = clip({ link: "https://medal.tv/clip/b", sizeBytes: 0 });
  const { sync } = harness([a, b]);

  sync.schedulePush();
  t.mock.timers.tick(400); // fires pushNow; its PUT is now in flight
  await settle();
  // A size lands for `a` while the PUT is still open — it was NOT in the request that's in flight.
  a.sizeBytes = 9_000_000;
  http.hold();
  await settle();

  const before = http.calls.length;
  await sync.flushOnLeave();
  const owed = http.calls.slice(before);
  assert.equal(owed.length, 1, "the mid-write size must still be owed to the server");
  assert.equal(owed[0].method, "PATCH");
  assert.equal(owed[0].body.cards[0].size, 9_000_000, "and it goes up with the new value");
});

test("a write the server capped warns the user how many clips were lost", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const http = stubFetch({ respond: () => ({ ok: true, json: async () => ({ clips: [], dropped: 42 }) }) });
  t.after(http.restore);
  const { sync, statuses } = harness([clip()]);

  sync.schedulePush();
  t.mock.timers.tick(400);
  await settle();

  const warning = statuses.find((text) => text.includes("42"));
  assert.ok(warning, `expected a warning naming the dropped count, got: ${JSON.stringify(statuses)}`);
  assert.match(warning, /weren't saved/);
});

test("a change during a full-grid write is still owed afterwards", async (t) => {
  // Same discipline on the PUT path. A fresh grid (nothing recorded yet) makes the first write a
  // full-grid PUT; a size that lands during it must not be credited to that PUT.
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const http = stubFetch({
    respond: (_call, nth) =>
      nth === 1
        ? new Promise((resolve) => {
            http.hold = () => resolve({ ok: true, json: async () => ({ clips: [] }) });
          })
        : { ok: true, json: async () => ({ clips: [] }) },
  });
  t.after(http.restore);
  const a = clip({ link: "https://medal.tv/clip/a", sizeBytes: 0 });
  const b = clip({ link: "https://medal.tv/clip/b", sizeBytes: 0 });
  const { sync } = harness([a, b]);

  sync.schedulePush();
  t.mock.timers.tick(400); // fresh grid → full-grid PUT, now in flight
  await settle();
  assert.equal(http.calls[0].method, "PUT");
  a.sizeBytes = 9_000_000; // lands during the PUT
  http.hold();
  await settle();

  const before = http.calls.length;
  await sync.flushOnLeave();
  const owed = http.calls.slice(before);
  assert.equal(owed.length, 1, "the mid-write size is still owed");
  assert.equal(owed[0].method, "PATCH", "only one clip changed, so it goes up as a patch");
  assert.equal(owed[0].body.cards[0].size, 9_000_000);
});

test("a pending write is forced out just before a save locks the grid", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const http = stubFetch();
  t.after(http.restore);
  const { sync, lock } = harness([clip()]);

  sync.schedulePush();
  sync.flushPending();
  await settle();
  assert.equal(http.calls.length, 1, "a tick made seconds before Download would otherwise never arrive");

  // And with nothing waiting, it stays out of the way.
  http.calls.length = 0;
  lock();
  sync.flushPending();
  await settle();
  assert.deepEqual(http.calls, []);
});

test("stopping the push cancels a write that hasn't gone out", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const http = stubFetch();
  t.after(http.restore);
  const { sync } = harness([clip()]);

  sync.schedulePush();
  sync.stopPush();
  t.mock.timers.tick(10_000);
  await settle();
  assert.deepEqual(http.calls, []);
});

// ---- markSaved ----

test("markSaved stamps the clips a batch wrote and returns the ones it changed", () => {
  const clips = [clip({ link: "https://medal.tv/clips/aaa" }), clip({ link: "https://medal.tv/clips/bbb" })];
  const changed = markSaved(clips, [
    { link: "https://medal.tv/clips/aaa", savedAs: "A.mp4", savedAt: "2026-01-01T00:00:00.000Z" },
    { link: "https://medal.tv/clips/ccc", savedAs: "C.mp4", savedAt: "2026-01-01T00:00:00.000Z" }, // not on the grid
  ]);

  assert.equal(clips[0].savedAs, "A.mp4");
  assert.equal(clips[0].savedAt, "2026-01-01T00:00:00.000Z");
  assert.equal(clips[1].savedAs, undefined, "a clip the batch didn't write is left alone");
  assert.deepEqual(changed, [clips[0]], "only the stamped clip counts as changed, and the unknown link is ignored");
});

test("markSaved matches a clip by id, not by the exact link spelling", () => {
  // The page and the batch can hold different spellings of the same clip's page — a locale prefix, a
  // /games/… path — and a saved clip must be recognised whichever arrived.
  const clips = [clip({ link: "https://medal.tv/games/minecraft/clips/aaa" })];
  const changed = markSaved(clips, [{ link: "https://medal.tv/clips/aaa", savedAs: "A.mp4", savedAt: "x" }]);
  assert.equal(clips[0].savedAs, "A.mp4");
  assert.equal(changed.length, 1);
});

test("markSaved is a no-op when nothing changed, so it doesn't force a write", () => {
  const clips = [clip({ link: "https://medal.tv/clips/aaa", savedAs: "A.mp4", savedAt: "x" })];
  const changed = markSaved(clips, [{ link: "https://medal.tv/clips/aaa", savedAs: "A.mp4", savedAt: "x" }]);
  assert.deepEqual(changed, []);
});

test("a saved clip's card carries savedAs and savedAt back to the server", () => {
  const card = cardForClip(clip({ savedAs: "A.mp4", savedAt: "2026-01-01T00:00:00.000Z" }));
  assert.equal(card.savedAs, "A.mp4");
  assert.equal(card.savedAt, "2026-01-01T00:00:00.000Z");
  // And an unsaved clip carries neither, so the two are distinguishable on the wire.
  const plain = cardForClip(clip());
  assert.equal("savedAs" in plain, false);
});

// ---- mergeStoredCards: painting the server's grid over the page's ----
//
// Adoption is what a reload, a second tab, and a tab that was open while a batch finished all go
// through, and the download mark is the field it gets wrong most easily. A batch that ends with every
// tab closed writes `savedAs` into the stored grid itself (see `stampSaved` in
// ../../../src/collection/store.js); the page only ever sees that mark by re-reading. So if the merge
// drops the mark, the clip the user just saved comes back looking unsaved — and the next "Download"
// offers it again.

const stored = (over = {}) => ({
  link: "https://medal.tv/clips/aaa",
  url: "https://cdn/aaa.mp4",
  title: "Clip",
  game: "Game",
  username: "someone",
  thumbnail: "",
  date: null,
  size: 1000,
  selected: true,
  ...over,
});

test("adopting the stored grid copies a download mark the page never had", () => {
  // The batch finished with this tab closed, so the server holds the mark and the page's clip doesn't.
  const page = [clip({ link: "https://medal.tv/clips/aaa" })];
  const merged = mergeStoredCards(page, [stored({ savedAs: "A.mp4", savedAt: "2026-12-11T01:00:00.000Z" })]);

  assert.equal(merged[0].savedAs, "A.mp4", "the clip shows as downloaded after the re-read");
  assert.equal(merged[0].savedAt, "2026-12-11T01:00:00.000Z");
});

test("a mark the server's card doesn't carry is kept from the page", () => {
  // The mirror image: a clip this page stamped from a batch it watched, against a stored card that
  // hasn't caught up yet. Re-adopting must not un-download it in front of the user.
  const page = [clip({ link: "https://medal.tv/clips/aaa", savedAs: "A.mp4", savedAt: "x" })];
  const merged = mergeStoredCards(page, [stored()]);

  assert.equal(merged[0].savedAs, "A.mp4");
  assert.equal(merged[0].savedAt, "x");
});

test("the server's mark wins over the page's, because the save is the authority", () => {
  // The server's name is the one that was actually written, `_2` de-dup suffix and all; the page's is
  // whatever an earlier batch saw. When the two disagree, the file on disk is the truth.
  const page = [clip({ link: "https://medal.tv/clips/aaa", savedAs: "A.mp4", savedAt: "old" })];
  const merged = mergeStoredCards(page, [stored({ savedAs: "A_2.mp4", savedAt: "new" })]);

  assert.equal(merged[0].savedAs, "A_2.mp4");
  assert.equal(merged[0].savedAt, "new");
});

test("a mark survives the merge across the two spellings of a clip link", () => {
  // The page holds the /games/… spelling; the stored card is the bare /clips/… one the save wrote.
  // Matching by clip id is what lets the mark land at all.
  const page = [clip({ link: "https://medal.tv/games/rl/clips/aaa" })];
  const merged = mergeStoredCards(page, [stored({ link: "https://medal.tv/clips/aaa", savedAs: "A.mp4", savedAt: "t" })]);

  assert.equal(merged[0].savedAs, "A.mp4");
  assert.equal(merged[0].link, "https://medal.tv/games/rl/clips/aaa", "and the clip keeps its own link");
});

test("adoption keeps the page's clip objects, so an in-flight probe still lands", () => {
  // The size pump and the link walk hold references to the clips they're working on. Replacing them
  // with look-alikes would leave a probe writing into an object nothing is rendering.
  const a = clip({ link: "https://medal.tv/clips/aaa" });
  const merged = mergeStoredCards([a], [stored({ size: 4000 })]);

  assert.equal(merged[0], a, "the same object, not a copy");
  assert.equal(a.sizeBytes, 4000, "and the server's fields were copied onto it");
});

test("membership and order follow the server, so a clip another tab removed stays gone", () => {
  const page = [
    clip({ link: "https://medal.tv/clips/aaa" }),
    clip({ link: "https://medal.tv/clips/removed" }),
  ];
  const merged = mergeStoredCards(page, [stored({ link: "https://medal.tv/clips/zzz" }), stored({ link: "https://medal.tv/clips/aaa" })]);

  assert.deepEqual(merged.map((c) => c.link), ["https://medal.tv/clips/zzz", "https://medal.tv/clips/aaa"]);
});

test("a link this page resolved and the server hasn't heard of is kept", () => {
  // A disguised clip's link costs a whole clip page to unlock. Re-paying for it because a sibling's
  // write landed a moment ago is the worse outcome.
  const page = [clip({ link: "https://medal.tv/clips/aaa", url: "https://cdn/resolved.mp4" })];
  const merged = mergeStoredCards(page, [stored({ url: "" })]);

  assert.equal(merged[0].url, "https://cdn/resolved.mp4");
});
