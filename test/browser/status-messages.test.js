import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { PUBLIC_DIR } from "../../src/config.js";
import { createSaveFlow } from "../../public/js/app/save-flow.js";
import { createStore } from "../../public/js/lib/store.js";
import { state } from "../../public/js/app/state.js";

// Two status lines that used to be wrong, both about telling the user something they could act on.
//
// 1. "Tick at least one clip to download" was the only answer a Download press gave when there was
//    nothing to take — including the case where the queue was simply empty, which is a different
//    problem with different advice. The click handler now says the one thing that's true in each case,
//    and keeps the old wording for the case it was ever right for.
//
// 2. The "over 5,000 clips" warning went out through `setStatus`, so the next sentence the page wrote
//    erased it — usually a size probe finishing a second later. It has its own element now, and the
//    renderer only takes it away once the grid is back under the ceiling.
//
// render.js can't be imported by `node --test` (it uses the `@shared/` import map and a real DOM), so
// its half is checked against the source, the way ./collection-sync.test.js checks main.js.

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

/**
 * Drives a save flow with no page, recording what it said.
 *
 * `selected` defaults to "every ticked clip on the queue", which is what main.js hands the flow.
 */
function harness(t, { clips, selected = clips.filter((c) => c.selected !== false) }) {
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
    state.clips = [];
    state.done = [];
  });
  return { save, statuses };
}

// ---- The Download press with nothing to take ----

test("a Download press with nothing ticked still says to tick something", async (t) => {
  const { save, statuses } = harness(t, { clips: [clip({ selected: false })], selected: [] });
  await save.onSaveClicked();

  assert.deepEqual(statuses, ["Tick at least one clip to download."]);
});

test("a Download press with an empty queue says to add clips first", async (t) => {
  // The old sentence told someone with nothing queued to tick a clip they don't have.
  const { save, statuses } = harness(t, { clips: [] });
  await save.onSaveClicked();

  assert.deepEqual(statuses, ["Nothing is queued. Fetch a profile or paste some links first."]);
});

test("a clip the user asked for again is not held back", async (t) => {
  // Nothing on a card says "already downloaded" any more: a clip that saved has left the queue, and
  // one the user pulled back with "Download again" is a clip they want again.
  const { save, statuses } = harness(t, { clips: [clip({ savedAs: "clip.mp4" })] });
  await save.onSaveClicked();
  await settle();

  assert.deepEqual(statuses, ["A download is already running. Wait for it to finish, then save again."], "the press got past the guard");
});

// ---- What the summary line and the button say ----

test("the summary line counts the failed clips still in the queue", () => {
  // Failed clips no longer have a list of their own, so the summary is the only standing answer to
  // "did that batch work?". Without it, a queue that's half failures looks exactly like a queue that's
  // waiting its turn — and the failures may be on another page of the grid entirely.
  assert.match(RENDER, /const failed = state\.clips\.filter\(\(clip\) => clip\.failed === true\)\.length;/);
  assert.match(RENDER, /const failedNote = failed \? ` · \$\{failed\} failed` : "";/);
});

test("the Download button names what a press would take", () => {
  // "Download all" when everything on the queue is ticked, "Download 3" when three of them are. The
  // count is the queue's, never the done list's — pressing the button must never re-fetch a saved clip.
  assert.match(RENDER, /const all = chosen\.length === total;/);
  assert.match(RENDER, /elements\.saveLabel\.textContent = all \? "Download all" : `Download \$\{chosen\.length\}`;/);
});

test("there is no retry button and no skip-downloaded preference", () => {
  // "Retry" is pressing Download again, because a failed clip never left the queue. The skip existed
  // to protect a user from re-downloading what they'd saved; the done list does that instead.
  assert.doesNotMatch(RENDER, /setRetryButton|refreshDownloadedState|skipDownloaded|downloadable\(/);
  assert.doesNotMatch(INDEX, /id="retry-failed"|id="skip-downloaded"/);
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
    summary.indexOf("if (total < MAX_CARDS)") < summary.indexOf('elements.summaryText.textContent = state.done.length'),
    "the check precedes the empty-grid return",
  );
});

test("the ceiling counts the queue and the done list together", () => {
  // The server caps the two lists as one, so a page that only counted the queue would keep adding
  // long past the point where the server has started dropping clips.
  assert.match(RENDER, /const total = state\.clips\.length \+ state\.done\.length;/);
});

// ---- the done list ----

test("the done list is there, and folded up until something is in it", () => {
  // Collapsed by default is the point: the queue is what the user works on, and a record of every
  // saved clip shouldn't push it off the screen. Both the section and its body start hidden — the
  // section because an empty list is nothing to fold, the body because opening it is a choice.
  assert.match(INDEX, /<section id="done-section" class="done" hidden>/);
  assert.match(INDEX, /<div id="done-body" class="done-body" hidden>/);
  assert.match(INDEX, /id="done-toggle"[^>]*aria-expanded="false"[^>]*aria-controls="done-body"/);
  assert.match(INDEX, /Done this session/);
});

test("every element the renderer asks for exists in the markup", () => {
  // render.js looks these up by id at module scope and never checks them, so a renamed id is a page
  // that throws on load rather than one that shows a missing list.
  const ids = [...RENDER.matchAll(/document\.getElementById\("([^"]+)"\)/g)].map((m) => m[1]);
  assert.ok(ids.length > 20, "the renderer should be looked up by id, not by hand");
  for (const id of ids) {
    assert.match(INDEX, new RegExp(`id="${id}"`), `index.html is missing #${id} the renderer looks for`);
  }
});

test("a saved clip's only actions are to take it again or forget it", () => {
  // No tick, no filter, no paging: the queue owns all of that. "Download again" is the whole reason the
  // list is interactive, and it's spelled out because "requeue" means nothing to a user.
  assert.match(RENDER, /makeElement\("button", "done-again", "Download again"\)/);
  assert.match(RENDER, /makeElement\("button", "done-remove", "remove"\)/);
  const block = RENDER.slice(RENDER.indexOf("// ---- Done this session ----"), RENDER.indexOf("/** Redraw the current page of clips"));
  assert.ok(block.length > 500, "the done list is its own block in the renderer");
  assert.doesNotMatch(block, /checkbox|selectAll|filterTerms|PAGE_SIZE/, "none of the queue's machinery leaks into the record");
});

// ---- a failed clip in the queue ----

test("a failed clip says so on its own tile, not only in the summary", () => {
  // The summary's "· 3 failed" tells you there's a problem; the tile tells you *which* one. Both are
  // needed because the failed clips may be on another page of the grid, and a user who can't see which
  // clips failed has no way to know whether pressing Download again is worth the wait.
  assert.match(RENDER, /card\.cardEl\.classList\.toggle\("failed", clip\.failed === true\);/);
  assert.match(RENDER, /card\.failedChip\.hidden = !failed;/);
  // The message itself is shown when the server had one, because "it failed" is not an explanation.
  assert.match(RENDER, /card\.failedLine\.hidden = !\(failed && clip\.failedMessage\);/);
  assert.match(RENDER, /makeElement\("p", "clip-failed"\)/, "the line is a real element, not just a class on the tile");
});

test("the failure treatment is in the stylesheet the page loads", () => {
  const CSS = fs.readFileSync(path.join(PUBLIC_DIR, "css", "collection.css"), "utf8");
  assert.match(CSS, /\.card\.failed\b/);
  assert.match(CSS, /\.chip\.failed\b/);
  assert.match(CSS, /\.clip-failed\b/);
  assert.match(CSS, /\.done-list\b/);
});
