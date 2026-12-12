import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { PUBLIC_DIR } from "../../src/config.js";
import { createSaveFlow } from "../../public/js/app/save-flow.js";
import { createStore } from "../../public/js/lib/store.js";
import { state } from "../../public/js/app/state.js";
import { downloadable } from "../../public/js/app/downloaded.js";

// Two status lines that used to be wrong, both about telling the user something they could act on.
//
// 1. "Tick at least one clip to download" was the only answer a Download press gave when there was
//    nothing to take — including the case where clips *were* ticked and "Skip downloaded" was holding
//    every one of them back. The advice was wrong, and the control that would fix it is a checkbox up
//    in the header. The summary line is where the hint now lives (see `updateSummary` in
//    public/js/ui/render.js); the click handler keeps the same wording as a safety net, because the
//    button is disabled whenever a save would take nothing and the two could otherwise drift apart.
//
// 2. The "over 5,000 clips" warning went out through `setStatus`, so the next sentence the page wrote
//    erased it — usually a size probe finishing a second later. It has its own element now, and the
//    renderer only takes it away once the grid is back under the ceiling.
//
// render.js can't be imported by `node --test` (it uses the `@shared/` import map and a real DOM), so
// its half is checked against the source, the way ./retry-save.test.js checks main.js.

const RENDER = fs.readFileSync(path.join(PUBLIC_DIR, "js", "ui", "render.js"), "utf8");
const COLLECTION = fs.readFileSync(path.join(PUBLIC_DIR, "js", "app", "collection.js"), "utf8");
const INDEX = fs.readFileSync(path.join(PUBLIC_DIR, "index.html"), "utf8");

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

/**
 * Stands in for `fetch` with a batch that's refused as busy.
 *
 * The tests below that *do* have something to download need the press to get past the guard without
 * transferring anything. A 409 is the cheapest honest answer: the flow reports "already running" and
 * stops, which is distinguishable from the guard's own message.
 */
function busyFetch() {
  const previous = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: false,
    status: 409,
    text: async () => "",
    json: async () => ({ status: "busy" }),
  });
  return { restore: () => (globalThis.fetch = previous) };
}

/** Lets the promises the save path just started settle. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

/** A `localStorage` that answers, so the skip preference can be set to either value. */
function storageWith(skipOn) {
  const values = skipOn ? new Map() : new Map([["badge.skipDownloaded", "0"]]);
  return {
    getItem: (key) => (values.has(key) ? values.get(key) : null),
    setItem: (key, value) => values.set(key, value),
  };
}

/**
 * Drives a save flow with no page, recording what it said.
 *
 * `skip` is installed as `localStorage` for the duration: the preference is read from web storage, and
 * in bare Node there is none, which means "on" — so a test that wants it off has to say so.
 */
function harness(t, { clips, skip = true, selected = downloadable(clips.filter((c) => c.selected !== false), skip) }) {
  const previous = globalThis.localStorage;
  Object.defineProperty(globalThis, "localStorage", { value: storageWith(skip), configurable: true });
  const http = busyFetch();
  state.clips = clips;
  const statuses = [];
  const save = createSaveFlow({
    store: createStore({ fetching: false, saving: false }),
    grid: { flushPending: async () => {} },
    ui: { setStatus: (text) => statuses.push(text) },
    selectedClips: () => selected,
  });
  t.after(() => {
    // The busy branch hands the page back by restarting the idle job watch, and its 5-second timer
    // would keep the test process alive.
    save.stopJobWatch();
    http.restore();
    Object.defineProperty(globalThis, "localStorage", { value: previous, configurable: true });
    state.clips = [];
  });
  return { save, statuses };
}

// ---- The Download press with nothing to take ----

test("a Download press with nothing ticked still says to tick something", async (t) => {
  const { save, statuses } = harness(t, { clips: [clip({ selected: false })], selected: [] });
  await save.onSaveClicked();

  assert.deepEqual(statuses, ["Tick at least one clip to download."]);
});

test("a Download press where the skip holds back every ticked clip says so instead", async (t) => {
  const { save, statuses } = harness(t, { clips: [clip({ savedAs: "clip.mp4" })], selected: [] });
  await save.onSaveClicked();

  assert.equal(statuses.length, 1, "the press stops at the guard");
  assert.match(statuses[0], /already downloaded/);
  assert.match(statuses[0], /Skip downloaded/);
  assert.doesNotMatch(statuses[0], /Tick at least one clip/, "the old wording is wrong for a grid that is all ticked");
});

test("the same grid with the skip off is not refused", async (t) => {
  // The safety net must not become a new way to block a download: with the skip off, a downloaded clip
  // is a clip the user asked for again, and `selectedClips` already includes it.
  const { save, statuses } = harness(t, { clips: [clip({ savedAs: "clip.mp4" })], skip: false });
  await save.onSaveClicked();
  await settle();

  assert.deepEqual(statuses, ["A download is already running. Wait for it to finish, then save again."], "the press got past the guard");
});

test("a partly-downloaded grid isn't told the skip is the problem", async (t) => {
  // One clip held back, one not: a save *can* go, and it does. Naming the skip here would be noise.
  const { save, statuses } = harness(t, {
    clips: [clip({ link: "https://medal.tv/clip/a", savedAs: "a.mp4" }), clip({ link: "https://medal.tv/clip/b" })],
  });
  await save.onSaveClicked();
  await settle();

  assert.deepEqual(statuses, ["A download is already running. Wait for it to finish, then save again."], "the untouched clip is enough for the press to go ahead");
});

// ---- The summary line's hint ----

test("the summary line explains an all-downloaded grid, and only that grid", () => {
  // It needs something ticked (`selected.length > 0`) *and* nothing left after the skip
  // (`count === 0`). Without the first half, a user who simply unticked everything is told to untick
  // the skip, which is not their problem.
  assert.match(RENDER, /const skipNote =\s*skip && selected\.length > 0 && count === 0/, "the hint is gated on a ticked-but-fully-held-back grid");
  assert.match(RENDER, /everything ticked is already downloaded/, "and says what to do about it");
  // Both branches of the line (nothing probed yet / sizes known) have to carry it, or the hint
  // disappears as soon as a size probe lands.
  assert.equal(RENDER.match(/\$\{downloadedNote\}\$\{skipNote\}/g).length, 2, "both summary branches end with the hint");
});

// ---- The over-the-cap warning outlives the status line ----

test("the cap warning has its own element, not the status line", () => {
  assert.match(INDEX, /<p id="cap-notice" class="cap-notice" role="status" aria-live="polite" hidden><\/p>/);
  // The write scheduler shows it; it no longer writes into the status line, which is a running
  // commentary that the next sentence overwrites.
  assert.match(COLLECTION, /if \(op\.op === "add" && answer\.dropped\) setCapNotice\(answer\.dropped\);/);
  assert.doesNotMatch(COLLECTION, /setStatus\(droppedSentence/, "the status line is no longer where it goes");
});

test("the cap warning is only cleared once the grid is back under the ceiling", () => {
  // Hiding it on any render would erase it again as soon as anything repainted, which is the bug.
  assert.match(RENDER, /if \(total < MAX_CARDS\) setCapNotice\(0\);/, "it goes away when the grid drops under the cap");
  // And that check runs before the empty-grid early return, so clearing the collection clears it too.
  const summary = RENDER.slice(RENDER.indexOf("function updateSummary()"));
  assert.ok(
    summary.indexOf("if (total < MAX_CARDS)") < summary.indexOf('elements.summaryText.textContent = "Nothing added yet"'),
    "the check precedes the empty-grid return",
  );
});
