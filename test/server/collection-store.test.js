import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { MAX_CARDS, createCollectionStore } from "../../src/collection/store.js";

// The grid changes by *operations*, and this file is where that's pinned. Each one touches only the
// fields it's named for, which is what makes a write from a stale tab safe: a page that has never
// heard of a clip can name it all it likes and can't replace the stored card with its own blank one.
// The stale-tab cases are at the bottom, and they're the reason there is no whole-grid write.

const card = (link, extra = {}) => ({ link, title: link.split("/").pop(), ...extra });

/** A store backed by a throwaway file, so persistence is exercised for real. */
function fileStore(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "badge-collection-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "collection.json");
  return { file, store: createCollectionStore({ file }) };
}

const links = (store) => store.get().map((c) => c.link);

// ---- addClips ----

test("a fresh store has an empty grid", () => {
  assert.deepEqual(createCollectionStore().get(), []);
});

test("adding clips appends them in order and echoes the grid", () => {
  const store = createCollectionStore();

  const { cards, added, dropped } = store.addClips([card("https://medal.tv/c/1"), card("https://medal.tv/c/2")]);
  assert.equal(added, 2);
  assert.equal(dropped, 0);
  assert.deepEqual(cards.map((c) => c.link), ["https://medal.tv/c/1", "https://medal.tv/c/2"]);
  assert.deepEqual(links(store), ["https://medal.tv/c/1", "https://medal.tv/c/2"]);
});

test("adding at the start puts them above what's already there", () => {
  const store = createCollectionStore();
  store.addClips([card("https://medal.tv/c/old")]);

  const { cards } = store.addClips([card("https://medal.tv/c/new")], { at: "start" });
  assert.deepEqual(cards.map((c) => c.link), ["https://medal.tv/c/new", "https://medal.tv/c/old"]);
});

test("a clip the grid already holds is skipped, not duplicated", () => {
  // Two tabs pasting the same link, a scrape that streams a clip it already streamed, a page that
  // re-runs a fetch — all of them arrive here, and none may produce a second tile for one clip.
  const store = createCollectionStore();
  store.addClips([card("https://medal.tv/c/1", { title: "first" })]);

  const { cards, added } = store.addClips([card("https://medal.tv/c/1", { title: "second" })]);
  assert.equal(added, 0);
  assert.equal(cards.length, 1);
  assert.equal(cards[0].title, "first", "the stored card is left alone, not overwritten");
});

test("the dedupe is by clip, so the two spellings of a link agree", () => {
  // The page spells a clip's page `/clips/abc`; a profile link spells it `/games/rl/clips/abc`. Same
  // clip, one tile.
  const store = createCollectionStore();
  store.addClips([card("https://medal.tv/games/rl/clips/abc")]);

  const { added } = store.addClips([card("https://medal.tv/clips/abc")]);
  assert.equal(added, 0);
  assert.equal(store.get().length, 1);
});

test("a card that isn't clip-shaped is dropped rather than stored", () => {
  const store = createCollectionStore();
  const { cards } = store.addClips([
    null,
    "not an object",
    {}, // no link and no url: a tile that does nothing when clicked
    { title: "no way to open it" },
    card("https://medal.tv/c/ok"),
    { url: "https://cdn.medal.tv/mediac/x.mp4" }, // a cdn url alone is still openable
  ]);
  assert.deepEqual(cards.map((c) => c.link || c.url), ["https://medal.tv/c/ok", "https://cdn.medal.tv/mediac/x.mp4"]);
});

test("a card with no link can't be matched, so it can only ever be new", () => {
  // Nothing to dedupe against. It's stored, because a cdn-url-only clip is still a clip the user asked
  // for — but it's the one case the key can't help with, so it's worth knowing about.
  const store = createCollectionStore();
  store.addClips([{ url: "https://cdn.medal.tv/a.mp4" }]);
  assert.equal(store.get().length, 1);
});

test("adding past the card cap keeps what fits and reports the rest", () => {
  const store = createCollectionStore();
  const cards = Array.from({ length: MAX_CARDS + 50 }, (_, i) => card(`https://medal.tv/c/${i}`));

  const { cards: kept, added, dropped } = store.addClips(cards);
  assert.equal(kept.length, MAX_CARDS);
  assert.equal(added, MAX_CARDS);
  assert.equal(dropped, 50, "the caller is told how many clips didn't fit, so it can say so");
  assert.equal(kept[0].link, "https://medal.tv/c/0", "losing the tail of a list beats losing the list");
});

test("a full grid reports every new clip as dropped", () => {
  const store = createCollectionStore();
  store.addClips(Array.from({ length: MAX_CARDS }, (_, i) => card(`https://medal.tv/c/${i}`)));

  const { added, dropped } = store.addClips([card("https://medal.tv/c/extra")]);
  assert.equal(added, 0);
  assert.equal(dropped, 1);
});

test("a non-array add stores nothing rather than throwing", () => {
  const store = createCollectionStore();
  assert.deepEqual(store.addClips(undefined).cards, []);
  assert.deepEqual(store.addClips("clips").cards, []);
});

test("an add sanitises the cards it's given", () => {
  const store = createCollectionStore();
  const { cards } = store.addClips([{ link: "https://medal.tv/c/1", title: "x".repeat(10_000) }]);
  assert.ok(cards[0].title.length < 10_000, "an operation is not a way around the card limits");
});

test("a saved clip's savedAs and savedAt survive the round trip", () => {
  const store = createCollectionStore();
  const { cards } = store.addClips([card("https://medal.tv/c/1", { savedAs: "My Clip.mp4", savedAt: "2026-01-01T00:00:00.000Z" })]);
  assert.equal(cards[0].savedAs, "My Clip.mp4");
  assert.equal(cards[0].savedAt, "2026-01-01T00:00:00.000Z");

  // A card that was never saved carries them as empty, so a page can tell the two apart.
  store.addClips([card("https://medal.tv/c/2")]);
  assert.equal(store.get()[1].savedAs, "");
  assert.equal(store.get()[1].savedAt, "");
});

// ---- removeClips ----

test("removing clips takes them out and leaves the rest in order", () => {
  const store = createCollectionStore();
  store.addClips([card("https://medal.tv/c/1"), card("https://medal.tv/c/2"), card("https://medal.tv/c/3")]);

  const { cards, removed } = store.removeClips(["https://medal.tv/c/2"]);
  assert.equal(removed, 1);
  assert.deepEqual(cards.map((c) => c.link), ["https://medal.tv/c/1", "https://medal.tv/c/3"]);
});

test("removing matches by clip, so either spelling of the link works", () => {
  const store = createCollectionStore();
  store.addClips([card("https://medal.tv/games/rl/clips/abc")]);

  assert.equal(store.removeClips(["https://medal.tv/clips/abc"]).removed, 1);
  assert.deepEqual(links(store), []);
});

test("removing a clip that isn't there is ignored", () => {
  // It may already have gone, from this tab or another. A second tab's remove arriving after this
  // tab's is the ordinary case, not an error.
  const store = createCollectionStore();
  store.addClips([card("https://medal.tv/c/1")]);

  const { cards, removed } = store.removeClips(["https://medal.tv/c/ghost"]);
  assert.equal(removed, 0);
  assert.equal(cards.length, 1);
});

test("an empty or missing remove list leaves the grid alone", () => {
  const store = createCollectionStore();
  store.addClips([card("https://medal.tv/c/1")]);
  assert.equal(store.removeClips(undefined).removed, 0);
  assert.equal(store.removeClips([]).removed, 0);
  assert.equal(store.removeClips([null, ""]).removed, 0);
  assert.equal(store.get().length, 1);
});

// ---- setSelection ----

test("ticking clips changes only the tick", () => {
  const store = createCollectionStore();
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

test("ticking a clip that isn't on the grid is ignored, not added", () => {
  const store = createCollectionStore();
  store.addClips([card("https://medal.tv/c/1")]);

  const { cards, changed } = store.setSelection([{ link: "https://medal.tv/c/ghost", selected: true }]);
  assert.equal(changed, 0);
  assert.equal(cards.length, 1, "selection is a property of a clip that's already there");
});

test("ticking nothing at all leaves the grid alone", () => {
  const store = createCollectionStore();
  store.addClips([card("https://medal.tv/c/1")]);
  assert.equal(store.setSelection(undefined).changed, 0);
  assert.equal(store.setSelection([{ selected: false }]).changed, 0, "an update with no link is skipped");
  assert.equal(store.get().length, 1);
});

// ---- stampSizes ----

test("recording a size changes only the size", () => {
  const store = createCollectionStore();
  store.addClips([card("https://medal.tv/c/1", { savedAs: "keep.mp4", selected: false })]);

  const { cards, stamped } = store.stampSizes([{ link: "https://medal.tv/c/1", size: 250, probed: true }]);
  assert.equal(stamped, 1);
  assert.equal(cards[0].size, 250);
  assert.equal(cards[0].probed, true);
  assert.equal(cards[0].savedAs, "keep.mp4", "a size report can't erase a download mark");
  assert.equal(cards[0].selected, false, "or a tick");
});

test("a probed size of zero is stored, because it's an answer", () => {
  // "Asked the CDN, got nothing" is worth remembering — it's what stops the summary's "still
  // counting" sign coming back on every reload.
  const store = createCollectionStore();
  store.addClips([card("https://medal.tv/c/1")]);

  assert.equal(store.stampSizes([{ link: "https://medal.tv/c/1", size: 0, probed: true }]).stamped, 1);
  assert.equal(store.get()[0].probed, true);
});

test("an unprobed zero is skipped, because it isn't an answer", () => {
  const store = createCollectionStore();
  store.addClips([card("https://medal.tv/c/1", { size: 900, probed: true })]);

  assert.equal(store.stampSizes([{ link: "https://medal.tv/c/1", size: 0, probed: false }]).stamped, 0);
  assert.equal(store.get()[0].size, 900, "a clip that hasn't been asked about doesn't lose its size");
});

test("reporting the size the grid already has is not a change", () => {
  const store = createCollectionStore();
  store.addClips([card("https://medal.tv/c/1", { size: 100, probed: true })]);
  assert.equal(store.stampSizes([{ link: "https://medal.tv/c/1", size: 100, probed: true }]).stamped, 0);
});

test("a size for a clip that isn't on the grid is ignored", () => {
  const store = createCollectionStore();
  assert.equal(store.stampSizes([{ link: "https://medal.tv/c/ghost", size: 10, probed: true }]).stamped, 0);
});

// ---- clear ----

test("clearing empties the grid, and clearing twice is not an error", () => {
  const store = createCollectionStore();
  store.addClips([card("https://medal.tv/c/1")]);
  assert.equal(store.clear(), true);
  assert.deepEqual(store.get(), []);
  assert.equal(store.clear(), false);
});

// ---- the stale tab ----
//
// A tab that has been open a while holds an out of date picture of the grid, and it will write from
// it: a tick, a size report, an add of a clip it's had since before the server changed anything.
// None of those may undo what the server recorded in the meantime — a "Downloaded" mark a save
// stamped, or a disguised clip's url a link walk paid a whole clip page for. That's what this block
// pins, and it's the reason there is no whole-grid write to get wrong.

test("an add from a stale tab can't undo a download mark", () => {
  const store = createCollectionStore();
  store.addClips([card("https://medal.tv/clips/abc")]);
  store.stampSaved("https://medal.tv/clips/abc", "abc.mp4", "2026-12-11T01:00:00.000Z");

  // The stale tab names the same clip, with no mark, because it left before the save finished.
  store.addClips([card("https://medal.tv/clips/abc")]);
  assert.equal(store.get()[0].savedAs, "abc.mp4");
  assert.equal(store.get()[0].savedAt, "2026-12-11T01:00:00.000Z");
});

test("an add from a stale tab can't undo a resolved url", () => {
  const store = createCollectionStore();
  store.addClips([card("https://medal.tv/clips/abc")]);
  store.stampUrl("https://medal.tv/clips/abc", "https://cdn.medal.tv/abc.mp4?auth=x");

  store.addClips([card("https://medal.tv/clips/abc")]);
  assert.equal(store.get()[0].url, "https://cdn.medal.tv/abc.mp4?auth=x");
});

test("an add from a stale tab can't undo either of them across the two spellings of a link", () => {
  // Stored under the page's short spelling, stamped by the save's and the walk's long ones.
  const store = createCollectionStore();
  store.addClips([card("https://medal.tv/clips/abc")]);
  store.stampSaved("https://medal.tv/games/fifa/clips/abc", "abc.mp4", "t");
  store.stampUrl("https://medal.tv/games/fifa/clips/abc", "https://cdn.medal.tv/abc.mp4");

  store.addClips([card("https://medal.tv/clips/abc")]);
  assert.equal(store.get()[0].savedAs, "abc.mp4", "clip id, not link string, is the match key");
  assert.equal(store.get()[0].url, "https://cdn.medal.tv/abc.mp4");
});

test("a tick from a stale tab can't undo a download mark or a url", () => {
  const store = createCollectionStore();
  store.addClips([card("https://medal.tv/clips/abc", { savedAs: "abc.mp4" })]);
  store.stampUrl("https://medal.tv/clips/abc", "https://cdn.medal.tv/abc.mp4");

  store.setSelection([{ link: "https://medal.tv/clips/abc", selected: false }]);
  const [one] = store.get();
  assert.equal(one.selected, false, "the tick it asked for did land");
  assert.equal(one.savedAs, "abc.mp4");
  assert.equal(one.url, "https://cdn.medal.tv/abc.mp4");
});

test("a size report from a stale tab can't undo a mark, a url or a tick", () => {
  const store = createCollectionStore();
  store.addClips([card("https://medal.tv/clips/abc", { size: 100, selected: false })]);
  store.stampSaved("https://medal.tv/clips/abc", "abc.mp4", "t");
  store.stampUrl("https://medal.tv/clips/abc", "https://cdn.medal.tv/abc.mp4");

  store.stampSizes([{ link: "https://medal.tv/clips/abc", size: 250, probed: true }]);
  const [one] = store.get();
  assert.equal(one.size, 250, "the size it asked to write did land");
  assert.equal(one.savedAs, "abc.mp4");
  assert.equal(one.url, "https://cdn.medal.tv/abc.mp4");
  assert.equal(one.selected, false);
});

test("a stale tab's remove only removes the clip it names", () => {
  // The whole reason a grid write had to be replaced: a page sending "this is the grid" deletes every
  // clip another tab added in the meantime, because the server can't tell "removed" from "hasn't
  // heard yet".
  const store = createCollectionStore();
  store.addClips([card("https://medal.tv/c/mine")]);
  store.addClips([card("https://medal.tv/c/theirs")]);

  store.removeClips(["https://medal.tv/c/mine"]);
  assert.deepEqual(links(store), ["https://medal.tv/c/theirs"], "the other tab's clip is untouched");
});

test("a stale tab can't grow the grid past the cap by re-adding what's already there", () => {
  const store = createCollectionStore();
  store.addClips(Array.from({ length: MAX_CARDS }, (_, i) => card(`https://medal.tv/c/${i}`)));

  const { added, dropped } = store.addClips(Array.from({ length: 10 }, (_, i) => card(`https://medal.tv/c/${i}`)));
  assert.equal(added, 0);
  assert.equal(dropped, 0, "nothing was new, so nothing was refused — and nothing was lost");
  assert.equal(store.get().length, MAX_CARDS);
});

// ---- stampSaved ----

test("stamping a clip by link marks its card as saved", () => {
  const store = createCollectionStore();
  store.addClips([card("https://medal.tv/games/rl/clips/abc", { title: "Goal" })]);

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
  store.addClips([card("https://medal.tv/games/rl/clips/abc")]);

  assert.equal(store.stampSaved("https://medal.tv/clips/abc", "a.mp4", "t"), 1);
  assert.equal(store.get()[0].savedAs, "a.mp4");
});

test("stamping a clip that isn't on the grid is ignored", () => {
  // A save can name a clip the user removed from the grid while the batch ran. The grid is what's
  // on screen, so a mark for a clip that isn't there has nowhere to go — and must not throw.
  const store = createCollectionStore();
  store.addClips([card("https://medal.tv/clips/keep")]);

  assert.equal(store.stampSaved("https://medal.tv/clips/gone", "x.mp4", "t"), 0);
  assert.equal(store.get()[0].savedAs, "", "the untouched card stays untouched");
});

test("stamping a link with no clip id does nothing", () => {
  const store = createCollectionStore();
  store.addClips([card("https://medal.tv/u/exampleuser")]);
  assert.equal(store.stampSaved("https://medal.tv/u/exampleuser", "x.mp4", "t"), 0);
});

test("a stamp survives a restart", (t) => {
  const { file, store } = fileStore(t);
  store.addClips([card("https://medal.tv/clips/abc")]);
  store.stampSaved("https://medal.tv/clips/abc", "abc.mp4", "2026-12-11T01:00:00.000Z");
  store.flush();

  const reopened = createCollectionStore({ file });
  assert.equal(reopened.get()[0].savedAs, "abc.mp4", "the mark was written, not just held in memory");
  assert.equal(reopened.get()[0].savedAt, "2026-12-11T01:00:00.000Z");
});

// ---- stampUrl ----

test("stamping a clip's url fills a card that had none", () => {
  const store = createCollectionStore();
  store.addClips([card("https://medal.tv/games/rl/clips/abc", { url: "" })]);

  const stamped = store.stampUrl("https://medal.tv/clips/abc", "https://cdn.medal.tv/abc.mp4?auth=x");
  assert.equal(stamped, 1);
  assert.equal(store.get()[0].url, "https://cdn.medal.tv/abc.mp4?auth=x");
});

test("stamping matches by clip id, so the two spellings of a link agree", () => {
  const store = createCollectionStore();
  store.addClips([card("https://medal.tv/games/rl/clips/abc")]);

  assert.equal(store.stampUrl("https://medal.tv/clips/abc", "https://cdn.medal.tv/abc.mp4"), 1);
  assert.equal(store.get()[0].url, "https://cdn.medal.tv/abc.mp4");
});

test("stamping never overwrites a url the card already has", () => {
  // A page that has since learned a fresher (or any) url wins; the job only fills blanks.
  const store = createCollectionStore();
  store.addClips([card("https://medal.tv/clips/abc", { url: "https://cdn.medal.tv/fresh.mp4" })]);

  assert.equal(store.stampUrl("https://medal.tv/clips/abc", "https://cdn.medal.tv/stale.mp4"), 0);
  assert.equal(store.get()[0].url, "https://cdn.medal.tv/fresh.mp4");
});

test("stamping an empty url does nothing", () => {
  // Medal refusing a clip is a `linkFailed` verdict, not a blank to stamp.
  const store = createCollectionStore();
  store.addClips([card("https://medal.tv/clips/abc")]);
  assert.equal(store.stampUrl("https://medal.tv/clips/abc", ""), 0);
  assert.equal(store.get()[0].url, "");
});

test("a stamped url survives a restart", (t) => {
  const { file, store } = fileStore(t);
  store.addClips([card("https://medal.tv/clips/abc")]);
  store.stampUrl("https://medal.tv/clips/abc", "https://cdn.medal.tv/abc.mp4");
  store.flush();

  const reopened = createCollectionStore({ file });
  assert.equal(reopened.get()[0].url, "https://cdn.medal.tv/abc.mp4", "the url was written, not just held in memory");
});

// ---- persistence ----

test("a flush writes the grid, and a new store reads it back", (t) => {
  const { file, store } = fileStore(t);
  store.addClips([card("https://medal.tv/c/1", { size: 500 }), card("https://medal.tv/c/2", { selected: false })]);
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
  store.addClips([card("https://medal.tv/c/1")]);
  store.flush();
  store.clear();
  store.flush();

  assert.deepEqual(createCollectionStore({ file }).get(), []);
});

test("a corrupt file starts empty rather than throwing", (t) => {
  const { file, store } = fileStore(t);
  store.addClips([card("https://medal.tv/c/1")]);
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
  store.addClips([card("https://medal.tv/c/2")]);
  store.flush();
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).map((c) => c.link), ["https://medal.tv/c/2"]);
});

test("only the newest few unreadable files are kept", (t) => {
  // A grid that goes unreadable once (a disk that filled, a container killed mid-write) and then keeps
  // starting empty would otherwise leave one sibling per restart forever, each a full serialisation of
  // a grid nobody can read, in the folder the user bind-mounted for their clips.
  const { file } = fileStore(t);
  const dir = path.dirname(file);
  // Named the way `preserveUnreadable` names them, oldest first: the name carries the timestamp the
  // rename used, which is what the pruning sorts by. Pre-made rather than produced by four restarts,
  // because two rescues in the same millisecond would collide on one name.
  const made = ["2024-01-01T00-00-00-000Z", "2024-01-02T00-00-00-000Z", "2024-01-03T00-00-00-000Z", "2024-01-04T00-00-00-000Z"].map(
    (stamp) => {
      const name = `collection.json.corrupt-1-${stamp}`;
      fs.writeFileSync(path.join(dir, name), `junk from ${stamp}`);
      return name;
    },
  );

  fs.writeFileSync(file, "{ this is not json");
  createCollectionStore({ file });

  const kept = fs.readdirSync(dir).filter((name) => name.startsWith("collection.json.corrupt-")).sort();
  assert.equal(kept.length, 3, "the new rescue pushed the oldest out");
  assert.ok(!kept.includes(made[0]), "the oldest is the one that went");
  assert.deepEqual(
    kept.filter((name) => made.includes(name)),
    made.slice(2),
    "the ones that survive are the newest ones",
  );
  // The rescue that just happened is always kept — it's the one a human would want.
  assert.ok(kept.some((name) => !made.includes(name)), "and the file just moved aside is among them");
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

  store.addClips([card("https://medal.tv/c/1")]);
  assert.doesNotThrow(() => store.flush(), "a failed disk write must not take the request down with it");
  assert.equal(store.get().length, 1, "the in-memory grid is still authoritative");
});

test("an in-memory store never touches the disk", () => {
  const store = createCollectionStore();
  store.addClips([card("https://medal.tv/c/1")]);
  assert.doesNotThrow(() => store.flush(), "flush with no file is a no-op");
});

// ---- The refusal mark ----

test("stamping a refusal records the verdict and its time", () => {
  const store = createCollectionStore();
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
  const store = createCollectionStore();
  store.addClips([card("https://medal.tv/clips/abc", { url: "https://cdn.medal.tv/abc.mp4" })]);

  assert.equal(store.stampLinkFailed("https://medal.tv/clips/abc", "2026-03-01T12:00:00.000Z"), 0);
  assert.equal(store.get()[0].linkFailed, false);
});

test("stamping a refusal on a clip that isn't on the grid is ignored", () => {
  const store = createCollectionStore();
  store.addClips([card("https://medal.tv/clips/keep")]);
  assert.equal(store.stampLinkFailed("https://medal.tv/clips/gone", "2026-03-01T12:00:00.000Z"), 0);
  assert.equal(store.get()[0].linkFailed, false);
});

test("a url clears a standing refusal", () => {
  // The pair has to move together: a card holding a real url *and* `linkFailed` reads as permanently
  // unavailable to the page, and the clip would never be sized or saved.
  const store = createCollectionStore();
  store.addClips([card("https://medal.tv/clips/abc")]);
  store.stampLinkFailed("https://medal.tv/clips/abc", "2026-03-01T12:00:00.000Z");

  assert.equal(store.stampUrl("https://medal.tv/clips/abc", "https://cdn.medal.tv/abc.mp4"), 1);
  const [saved] = store.get();
  assert.equal(saved.url, "https://cdn.medal.tv/abc.mp4");
  assert.equal(saved.linkFailed, false, "the verdict is withdrawn the moment the file is known");
  assert.equal(saved.linkFailedAt, "");
});

test("clearing a refusal is what the user's \"ask again\" does", () => {
  const store = createCollectionStore();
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
  const store = createCollectionStore();
  store.addClips([card("https://medal.tv/clips/abc", { url: "https://cdn.medal.tv/abc.mp4" })]);
  assert.equal(store.clearLinkFailed(["https://medal.tv/clips/abc"]), 0);
});

test("a refusal mark survives a restart", (t) => {
  const { file, store } = fileStore(t);
  store.addClips([card("https://medal.tv/clips/abc")]);
  store.stampLinkFailed("https://medal.tv/clips/abc", "2026-03-01T12:00:00.000Z");
  store.flush();

  const reopened = createCollectionStore({ file });
  assert.equal(reopened.get()[0].linkFailed, true);
  assert.equal(reopened.get()[0].linkFailedAt, "2026-03-01T12:00:00.000Z", "the age is the useful half");
});

test("an add carries the refusal the page sent it", () => {
  // A clip that arrives already refused — a paste whose link the page resolved on the way in — keeps
  // the verdict rather than being stored as a clip nobody has asked about.
  const store = createCollectionStore();
  const { cards } = store.addClips([card("https://medal.tv/clips/abc", { linkFailed: true, linkFailedAt: "2026-03-01T12:00:00.000Z" })]);
  assert.equal(cards[0].linkFailed, true);
  assert.equal(cards[0].linkFailedAt, "2026-03-01T12:00:00.000Z");
});

// ---- linkStateById ----

test("the walk is told what the grid already knows about its links", () => {
  const store = createCollectionStore();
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
});

test("what the walk is handed is a copy, not the card itself", () => {
  // A caller that kept a live reference could write through it and bypass everything in this file that
  // keeps the grid and the disk in step.
  const store = createCollectionStore();
  store.addClips([card("https://medal.tv/clips/abc")]);

  const known = store.linkStateById(["https://medal.tv/clips/abc"]);
  known.get("abc").url = "https://cdn.medal.tv/injected.mp4";
  assert.equal(store.get()[0].url, "", "the grid never saw the write");
});
