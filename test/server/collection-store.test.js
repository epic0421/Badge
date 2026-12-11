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
  const { cards: kept } = store.set([card("https://medal.tv/c/3")]);
  assert.deepEqual(kept.map((c) => c.link), ["https://medal.tv/c/3"]);
  assert.deepEqual(store.get().map((c) => c.link), ["https://medal.tv/c/3"]);
});

test("a saved clip's savedAs and savedAt survive the round trip", () => {
  const store = createCollectionStore();
  const { cards: kept } = store.set([card("https://medal.tv/c/1", { savedAs: "My Clip.mp4", savedAt: "2026-01-01T00:00:00.000Z" })]);
  assert.equal(kept[0].savedAs, "My Clip.mp4");
  assert.equal(kept[0].savedAt, "2026-01-01T00:00:00.000Z");

  // A card that was never saved carries them as empty, so a page can tell the two apart.
  const { cards: plain } = store.set([card("https://medal.tv/c/2")]);
  assert.equal(plain[0].savedAs, "");
  assert.equal(plain[0].savedAt, "");
});

test("a card that isn't clip-shaped is dropped rather than stored", () => {
  const store = createCollectionStore();
  const { cards: kept } = store.set([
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
  const { cards: kept, dropped } = store.set(cards);
  assert.equal(kept.length, MAX_CARDS);
  assert.equal(kept[0].link, "https://medal.tv/c/0", "losing the tail of a list beats losing the list");
  assert.equal(dropped, 50, "and the caller is told how many clips didn't fit, so it can say so");
});

test("a write within the cap reports nothing dropped", () => {
  const store = createCollectionStore();
  const { dropped } = store.set([card("https://medal.tv/c/1"), card("https://medal.tv/c/2")]);
  assert.equal(dropped, 0);
});

test("a non-array write stores nothing rather than throwing", () => {
  const store = createCollectionStore();
  assert.deepEqual(store.set(undefined).cards, []);
  assert.deepEqual(store.set("clips").cards, []);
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
  // A link walk that resolved a new clip's size between pushes is exactly this: the card is new to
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

// ---- stampSaved: the save marks the grid itself, as each file lands ----

test("stamping a clip by link marks its card as saved", () => {
  const store = createCollectionStore();
  store.set([card("https://medal.tv/games/rl/clips/abc", { title: "Goal" })]);

  const stamped = store.stampSaved("https://medal.tv/clips/abc", "Goal.mp4", "2026-12-11T01:00:00.000Z");
  assert.equal(stamped, 1);
  assert.deepEqual(
    [store.get()[0].savedAs, store.get()[0].savedAt],
    ["Goal.mp4", "2026-12-11T01:00:00.000Z"],
    "the mark lands on the card the user is looking at",
  );
});

test("stamping matches by clip id, so the two spellings of a link agree", () => {
  // The grid holds the /games/… spelling; the save reports the bare /clips/… one. Both key to the
  // same clip, and matching by id is the whole point — matching by link string would miss.
  const store = createCollectionStore();
  store.set([card("https://medal.tv/games/rl/clips/abc")]);

  assert.equal(store.stampSaved("https://medal.tv/clips/abc", "a.mp4", "t"), 1);
  assert.equal(store.get()[0].savedAs, "a.mp4");
});

test("stamping a clip that isn't on the grid is ignored", () => {
  // A save can name a clip the user removed from the grid while the batch ran. The grid is what's
  // on screen, so a mark for a clip that isn't there has nowhere to go — and must not throw.
  const store = createCollectionStore();
  store.set([card("https://medal.tv/clips/keep")]);

  assert.equal(store.stampSaved("https://medal.tv/clips/gone", "x.mp4", "t"), 0);
  assert.equal(store.get()[0].savedAs, "", "the untouched card stays untouched");
});

test("stamping a link with no clip id does nothing", () => {
  const store = createCollectionStore();
  store.set([card("https://medal.tv/u/exampleuser")]);
  assert.equal(store.stampSaved("https://medal.tv/u/exampleuser", "x.mp4", "t"), 0);
});

test("a stamp survives a restart", (t) => {
  const { file, store } = fileStore(t);
  store.set([card("https://medal.tv/clips/abc")]);
  store.stampSaved("https://medal.tv/clips/abc", "abc.mp4", "2026-12-11T01:00:00.000Z");
  store.flush();

  const reopened = createCollectionStore({ file });
  assert.equal(reopened.get()[0].savedAs, "abc.mp4", "the mark was written, not just held in memory");
  assert.equal(reopened.get()[0].savedAt, "2026-12-11T01:00:00.000Z");
});

// ---- mark preservation: a stale tab's write must not un-download a saved clip ----
//
// The download mark is the one field a page can be *behind* on: the server stamps it itself as a
// save lands (`stampSaved`), so a tab that started before the save finished still holds the clip
// without the mark. When that tab pushes its grid (whole, or as a pagehide patch), the mark must
// survive the write rather than being erased by a card that simply never learned about it.

test("a write keeps a saved mark the incoming card doesn't carry", () => {
  const store = createCollectionStore();
  store.set([card("https://medal.tv/clips/abc")]);
  store.stampSaved("https://medal.tv/clips/abc", "abc.mp4", "2026-12-11T01:00:00.000Z");

  // A stale tab pushes the same clip back without the mark. The mark stays.
  const { cards: kept } = store.set([card("https://medal.tv/clips/abc")]);
  assert.equal(kept[0].savedAs, "abc.mp4");
  assert.equal(kept[0].savedAt, "2026-12-11T01:00:00.000Z");
});

test("a write keeps the mark across the two spellings of a clip link", () => {
  const store = createCollectionStore();
  // Stored under the page's short spelling, stamped by the save's long spelling.
  store.set([card("https://medal.tv/clips/abc")]);
  store.stampSaved("https://medal.tv/games/fifa/clips/abc", "abc.mp4", "t");

  // The tab pushes the short spelling back without a mark; matching by clip id keeps it.
  const { cards: kept } = store.set([card("https://medal.tv/clips/abc")]);
  assert.equal(kept[0].savedAs, "abc.mp4", "clip id, not link string, is the match key");
});

test("a write still honours a mark the incoming card does carry", () => {
  const store = createCollectionStore();
  store.set([card("https://medal.tv/clips/abc", { savedAs: "old.mp4", savedAt: "old" })]);

  // An incoming card that carries its own mark wins — the page is authoritative about its own grid.
  const { cards: kept } = store.set([card("https://medal.tv/clips/abc", { savedAs: "new.mp4", savedAt: "new" })]);
  assert.equal(kept[0].savedAs, "new.mp4");
  assert.equal(kept[0].savedAt, "new");
});

test("a write to a different clip doesn't borrow another clip's mark", () => {
  const store = createCollectionStore();
  store.set([card("https://medal.tv/clips/abc")]);
  store.stampSaved("https://medal.tv/clips/abc", "abc.mp4", "t");

  // A grid that no longer contains the saved clip gains nothing from the old mark.
  const { cards: kept } = store.set([card("https://medal.tv/clips/xyz")]);
  assert.equal(kept.length, 1);
  assert.equal(kept[0].savedAs, "", "an unrelated clip is not stamped");
});

test("a pagehide patch keeps a saved mark the patch doesn't carry", () => {
  const store = createCollectionStore();
  store.set([card("https://medal.tv/clips/abc", { size: 100 })]);
  store.stampSaved("https://medal.tv/clips/abc", "abc.mp4", "2026-12-11T01:00:00.000Z");

  // A stale tab patches the card with a fresh size but no mark. The size updates; the mark stays.
  const kept = store.mergeCards([card("https://medal.tv/clips/abc", { size: 250 })]);
  assert.equal(kept[0].size, 250, "the patch still applies its own fields");
  assert.equal(kept[0].savedAs, "abc.mp4", "and doesn't erase the download mark");
});

// ---- stampUrl: a link job records a resolved url itself, as each one lands ----
//
// A disguised clip's url costs a whole clip page to obtain, so a job that has paid for it writes it
// straight into the grid rather than waiting for a page to report it — the same reason `stampSaved`
// exists. A blank url is "this writer doesn't know yet", never "this clip should have none", so a
// stale tab's write must not erase a url the server already resolved.

test("stamping a clip's url fills a card that had none", () => {
  const store = createCollectionStore();
  store.set([card("https://medal.tv/games/rl/clips/abc", { url: "" })]);

  const stamped = store.stampUrl("https://medal.tv/clips/abc", "https://cdn.medal.tv/abc.mp4?auth=x");
  assert.equal(stamped, 1);
  assert.equal(store.get()[0].url, "https://cdn.medal.tv/abc.mp4?auth=x");
});

test("stamping matches by clip id, so the two spellings of a link agree", () => {
  const store = createCollectionStore();
  store.set([card("https://medal.tv/games/rl/clips/abc")]);

  assert.equal(store.stampUrl("https://medal.tv/clips/abc", "https://cdn.medal.tv/abc.mp4"), 1);
  assert.equal(store.get()[0].url, "https://cdn.medal.tv/abc.mp4");
});

test("stamping never overwrites a url the card already has", () => {
  // A page that has since learned a fresher (or any) url wins; the job only fills blanks.
  const store = createCollectionStore();
  store.set([card("https://medal.tv/clips/abc", { url: "https://cdn.medal.tv/fresh.mp4" })]);

  assert.equal(store.stampUrl("https://medal.tv/clips/abc", "https://cdn.medal.tv/stale.mp4"), 0);
  assert.equal(store.get()[0].url, "https://cdn.medal.tv/fresh.mp4");
});

test("stamping an empty url does nothing", () => {
  // Medal refusing a clip is a `linkFailed` verdict, not a blank to stamp.
  const store = createCollectionStore();
  store.set([card("https://medal.tv/clips/abc")]);
  assert.equal(store.stampUrl("https://medal.tv/clips/abc", ""), 0);
  assert.equal(store.get()[0].url, "");
});

test("stamping a clip that isn't on the grid is ignored", () => {
  const store = createCollectionStore();
  store.set([card("https://medal.tv/clips/keep")]);
  assert.equal(store.stampUrl("https://medal.tv/clips/gone", "https://cdn.medal.tv/gone.mp4"), 0);
  assert.equal(store.get()[0].url, "");
});

test("a stamped url survives a restart", (t) => {
  const { file, store } = fileStore(t);
  store.set([card("https://medal.tv/clips/abc")]);
  store.stampUrl("https://medal.tv/clips/abc", "https://cdn.medal.tv/abc.mp4");
  store.flush();

  const reopened = createCollectionStore({ file });
  assert.equal(reopened.get()[0].url, "https://cdn.medal.tv/abc.mp4", "the url was written, not just held in memory");
});

test("a write keeps a url the incoming card doesn't carry", () => {
  const store = createCollectionStore();
  store.set([card("https://medal.tv/clips/abc")]);
  store.stampUrl("https://medal.tv/clips/abc", "https://cdn.medal.tv/abc.mp4");

  // A stale tab pushes the same clip back with no url. The resolved url stays.
  const { cards: kept } = store.set([card("https://medal.tv/clips/abc")]);
  assert.equal(kept[0].url, "https://cdn.medal.tv/abc.mp4");
});

test("a write still honours a url the incoming card does carry", () => {
  const store = createCollectionStore();
  store.set([card("https://medal.tv/clips/abc", { url: "https://cdn.medal.tv/old.mp4" })]);

  // An incoming card that carries its own url wins — the page is authoritative about its own grid.
  const { cards: kept } = store.set([card("https://medal.tv/clips/abc", { url: "https://cdn.medal.tv/new.mp4" })]);
  assert.equal(kept[0].url, "https://cdn.medal.tv/new.mp4");
});

test("a pagehide patch keeps a url the patch doesn't carry", () => {
  const store = createCollectionStore();
  store.set([card("https://medal.tv/clips/abc", { size: 100 })]);
  store.stampUrl("https://medal.tv/clips/abc", "https://cdn.medal.tv/abc.mp4");

  // A stale tab patches the card with a fresh size but no url. The size updates; the url stays.
  const kept = store.mergeCards([card("https://medal.tv/clips/abc", { size: 250 })]);
  assert.equal(kept[0].size, 250, "the patch still applies its own fields");
  assert.equal(kept[0].url, "https://cdn.medal.tv/abc.mp4", "and doesn't erase the resolved url");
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

test("an unparseable file is moved aside, not overwritten by the next write", (t) => {
  const { file } = fileStore(t);
  const junk = "{ this is not json, but it is data";
  fs.writeFileSync(file, junk);

  const store = createCollectionStore({ file });
  assert.deepEqual(store.get(), [], "and the grid starts empty");

  // The unreadable bytes are kept under a sibling name, so a human can look at them and the next
  // write can't destroy them.
  const dir = path.dirname(file);
  const aside = fs.readdirSync(dir).filter((name) => name.startsWith("collection.json.corrupt-"));
  assert.equal(aside.length, 1, "the corrupt file was renamed aside");
  assert.equal(fs.readFileSync(path.join(dir, aside[0]), "utf8"), junk, "with its contents intact");
  assert.ok(!fs.existsSync(file), "the original path is free for the next write");

  // A subsequent write lands at the real path, not the rescued one.
  store.set([card("https://medal.tv/c/2")]);
  store.flush();
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).map((c) => c.link), ["https://medal.tv/c/2"]);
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

// ---- The refusal mark ----
//
// A refusal costs a whole clip page to rediscover, so it's written into the card with the moment it
// was refused. The time is the point: without it a temporary "no" becomes a permanent one, and the
// walk has no way to tell that the wait in shared/link-retry.js has run out.

test("stamping a refusal records the verdict and its time", () => {
  const store = createCollectionStore();
  store.set([card("https://medal.tv/clips/abc")]);

  assert.equal(store.stampLinkFailed("https://medal.tv/clips/abc", "2026-03-01T12:00:00.000Z"), 1);
  const [saved] = store.get();
  assert.equal(saved.linkFailed, true);
  assert.equal(saved.linkFailedAt, "2026-03-01T12:00:00.000Z");
  assert.equal(saved.url, "", "a refusal is a verdict, not a blank url to be mistaken for one");
});

test("a refusal matches by clip id, so the two spellings of a link agree", () => {
  const store = createCollectionStore();
  store.set([card("https://medal.tv/games/rl/clips/abc")]);

  assert.equal(store.stampLinkFailed("https://medal.tv/clips/abc", "2026-03-01T12:00:00.000Z"), 1);
  assert.equal(store.get()[0].linkFailed, true);
});

test("a refusal never overwrites a url the card already has", () => {
  // A refusal arriving after a url is a stale answer from a walk that started before the url landed.
  // Writing it would mark a perfectly downloadable clip "unavailable".
  const store = createCollectionStore();
  store.set([card("https://medal.tv/clips/abc", { url: "https://cdn.medal.tv/abc.mp4" })]);

  assert.equal(store.stampLinkFailed("https://medal.tv/clips/abc", "2026-03-01T12:00:00.000Z"), 0);
  assert.equal(store.get()[0].linkFailed, false);
});

test("stamping a refusal on a clip that isn't on the grid is ignored", () => {
  const store = createCollectionStore();
  store.set([card("https://medal.tv/clips/keep")]);
  assert.equal(store.stampLinkFailed("https://medal.tv/clips/gone", "2026-03-01T12:00:00.000Z"), 0);
  assert.equal(store.get()[0].linkFailed, false);
});

test("a url clears a standing refusal", () => {
  // The pair has to move together: a card holding a real url *and* `linkFailed` reads as permanently
  // unavailable to the page, and the clip would never be sized or saved.
  const store = createCollectionStore();
  store.set([card("https://medal.tv/clips/abc")]);
  store.stampLinkFailed("https://medal.tv/clips/abc", "2026-03-01T12:00:00.000Z");

  assert.equal(store.stampUrl("https://medal.tv/clips/abc", "https://cdn.medal.tv/abc.mp4"), 1);
  const [saved] = store.get();
  assert.equal(saved.url, "https://cdn.medal.tv/abc.mp4");
  assert.equal(saved.linkFailed, false, "the verdict is withdrawn the moment the file is known");
  assert.equal(saved.linkFailedAt, "");
});

test("clearing a refusal is what the user's \"ask again\" does", () => {
  const store = createCollectionStore();
  store.set([card("https://medal.tv/clips/abc"), card("https://medal.tv/clips/def")]);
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
  const store = createCollectionStore();
  store.set([card("https://medal.tv/clips/abc", { url: "https://cdn.medal.tv/abc.mp4" })]);
  assert.equal(store.clearLinkFailed(["https://medal.tv/clips/abc"]), 0);
});

test("a refusal mark survives a restart", (t) => {
  const { file, store } = fileStore(t);
  store.set([card("https://medal.tv/clips/abc")]);
  store.stampLinkFailed("https://medal.tv/clips/abc", "2026-03-01T12:00:00.000Z");
  store.flush();

  const reopened = createCollectionStore({ file });
  assert.equal(reopened.get()[0].linkFailed, true);
  assert.equal(reopened.get()[0].linkFailedAt, "2026-03-01T12:00:00.000Z", "the age is the useful half");
});

test("a write carries the refusal the page sent it", () => {
  // The page learns a refusal from the walk's answer and pushes it back, so the verdict round-trips
  // through the grid rather than living only in the store.
  const store = createCollectionStore();
  const { cards: kept } = store.set([card("https://medal.tv/clips/abc", { linkFailed: true, linkFailedAt: "2026-03-01T12:00:00.000Z" })]);
  assert.equal(kept[0].linkFailed, true);
  assert.equal(kept[0].linkFailedAt, "2026-03-01T12:00:00.000Z");
});

test("a write can clear a refusal, which is how \"ask again\" survives a reload", () => {
  // Unlike a url or a download mark, a refusal is a verdict the page is allowed to withdraw, so the
  // store must not carry it across a write that says otherwise. Filling the blank here would put the
  // mark straight back after the user has asked for the clip to be chased again.
  const store = createCollectionStore();
  store.set([card("https://medal.tv/clips/abc")]);
  store.stampLinkFailed("https://medal.tv/clips/abc", "2026-03-01T12:00:00.000Z");

  const { cards: kept } = store.set([card("https://medal.tv/clips/abc", { linkFailed: false, linkFailedAt: "" })]);
  assert.equal(kept[0].linkFailed, false);
  assert.equal(kept[0].linkFailedAt, "");
});

test("the walk is told what the grid already knows about its links", () => {
  const store = createCollectionStore();
  store.set([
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
});

test("what the walk is handed is a copy, not the card itself", () => {
  // A caller that kept a live reference could write through it and bypass everything in this file that
  // keeps the grid and the disk in step.
  const store = createCollectionStore();
  store.set([card("https://medal.tv/clips/abc")]);

  const known = store.linkStateById(["https://medal.tv/clips/abc"]);
  known.get("abc").url = "https://cdn.medal.tv/injected.mp4";
  assert.equal(store.get()[0].url, "", "the grid never saw the write");
});
