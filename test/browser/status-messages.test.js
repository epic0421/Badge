import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { PUBLIC_DIR, SHARED_DIR } from "../../src/config.js";
import { readRendererSource } from "../helpers/ui-source.mjs";
import { createSaveFlow } from "../../public/js/app/save-flow.js";
import { createStore } from "../../public/js/lib/store.js";
import { state } from "../../public/js/app/state.js";
import { downloadLabel, summaryLine } from "../../shared/boot-state.js";

// What the page says, and where it says it.
//
// The page used to report in five places: a status line beside the Fetch button, a status line
// mirrored at the foot of the queue, a cap notice, progress text, and one-off hints. Two of them
// were wrong in the same way — a message that has to outlive the next sentence was being written into
// a line whose whole job is the next sentence — and the rest were wrong in the way that anything
// duplicated in two places is wrong: they eventually disagreed.
//
// So there is now exactly one status line, inside the sticky bar, and one banner for the problems that
// have to survive. What's pinned down here is that split, and the two sentences that were the original
// bug: the Download press with nothing to take, and the over-the-cap warning.
//
// render.js can't be imported by `node --test` (it uses the `@shared/` import map and a real DOM), so
// its half is checked against the source, the way ./queue-sync.test.js checks main.js.

const RENDER = readRendererSource();
const SHARED = fs.readFileSync(path.join(SHARED_DIR, "boot-state.js"), "utf8");
const MAIN = fs.readFileSync(path.join(PUBLIC_DIR, "js", "main.js"), "utf8");
const QUEUE = fs.readFileSync(path.join(PUBLIC_DIR, "js", "app", "queue.js"), "utf8");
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
  // Nothing on a row says "already downloaded" any more: a clip that saved has left the queue, and
  // one the user pulled back with "Download again" is a clip they want again.
  const { save, statuses } = harness(t, { clips: [clip({ savedAs: "clip.mp4" })] });
  await save.onSaveClicked();
  await settle();

  assert.deepEqual(statuses, ["A download is already running. Wait for it to finish, then save again."], "the press got past the guard");
});

test("a fast double Download press starts one batch, not two", async (t) => {
  // The button reads `saveController` to tell "start" from "cancel", but that isn't set until the
  // grid's pending writes have flushed. A second press inside that await used to see nothing busy and
  // start a second batch — which the server refused as busy, and whose handling reset the button to
  // "save" while the first batch kept running.
  const clips = [clip()];
  state.clips = clips;
  const previous = globalThis.fetch;
  let posts = 0;
  // The flush is held open so the second press lands squarely in the window before the controller exists.
  let releaseFlush;
  const gate = new Promise((resolve) => (releaseFlush = resolve));
  globalThis.fetch = async () => ({
    ok: false,
    status: 409,
    text: async () => "",
    json: async () => ({ status: "busy" }),
  });
  const save = createSaveFlow({
    store: createStore({ fetching: false, saving: false }),
    grid: { flushPending: async () => { posts += 1; await gate; } },
    ui: { setStatus: () => {} },
    selectedClips: () => clips,
  });
  t.after(() => {
    releaseFlush?.();
    save.stopJobWatch();
    globalThis.fetch = previous;
    state.clips = [];
    state.done = [];
  });

  const first = save.onSaveClicked();
  await settle(); // let the first press reach the flush and park on the gate
  await save.onSaveClicked(); // the double click, still inside the window
  releaseFlush();
  await first;
  await settle();

  assert.equal(posts, 1, "the flush ran once, so only one batch was started");
});

// ---- What the summary line and the button say ----

test("the summary line counts the failed clips still in the queue", () => {
  // Failed clips no longer have a list of their own, so the summary is the only standing answer to
  // "did that batch work?". Without it, a queue that's half failures looks exactly like a queue that's
  // waiting its turn — and the failures may be on another page of the list entirely.
  //
  // The sentence is built in shared/boot-state.js, the same code the server runs to write it into the
  // HTML before the first paint, so the rules are tested there as behaviour and only the wiring is
  // tested here.
  assert.match(RENDER, /const counts = stateCounts\(\);/);
  assert.match(RENDER, /elements\.summaryText\.textContent = summaryLine\(state\.clips, state\.done\.length\);/);
  assert.match(RENDER, /import \{ downloadLabel, summaryLine \} from "@shared\/boot-state\.js";/);
  // The size is left out while any clip is still being counted, because a total that's about to grow
  // is not a total.
  assert.match(SHARED, /const counting = list\.some\(stillCounting\);/);
  assert.match(SHARED, /if \(!counting && totalSize !== null && totalSize > 0\) parts\.push\(`about \$\{formatBytes\(totalSize\)\}`\);/);
  assert.match(SHARED, /if \(failed > 0\) parts\.push\(`\$\{failed\} failed`\);/);
});

test("the summary the renderer writes is the summary the server painted", () => {
  // The two used to be separate copies of the same rules, and they drifted: over an empty queue the
  // server painted "Download" while the renderer wrote "Download 0 clips", and the button grew 48
  // pixels on every blank refresh. One implementation, so there is nothing left to drift.
  const card = (over = {}) => ({ link: "https://medal.tv/clips/1/x", size: 0, probed: false, ...over });
  const sized = [card({ size: 4_000_000, probed: true }), card({ size: 9_000_000, probed: true })];

  // The server's spelling (`size`/`probed`) and the browser's (`sizeBytes`/`sizeProbed`) agree.
  assert.equal(summaryLine(sized), summaryLine(sized.map(serverToBrowserCard)));
  assert.equal(downloadLabel(sized), downloadLabel(sized.map(serverToBrowserCard)));
  assert.equal(summaryLine([]), "");
  assert.equal(downloadLabel([]), "Download", "an empty queue is a bare button, not a zero");
});

/** The browser's field names for the same card. */
function serverToBrowserCard(card) {
  const { size, probed, ...rest } = card;
  return { ...rest, sizeBytes: size, sizeProbed: probed };
}

test("the Download button names what a press would take", () => {
  // Always a number, because "Download all" over a filtered view was a button that lied: the press
  // took the whole queue while the screen showed a tenth of it.
  assert.match(RENDER, /elements\.downloadLabel\.textContent = downloadLabel\(state\.clips\);/);
  assert.doesNotMatch(RENDER, /"Download all"/);
  // The word the number counts is on the button too — "Download 279" reads as a version number as
  // easily as a count, and the singular is not "279 clips" with the s quietly missing.
  assert.match(SHARED, /"Download 1 clip"/);
  // And when a filter is hiding clips a press would still take, the status line says so rather than
  // letting the number look wrong. Two sentences, because "everything ticked, view narrowed" and
  // "some clips unticked" are different facts, and neither one guesses at the cause.
  assert.match(RENDER, /Download will take all \$\{total\.toLocaleString\("en-US"\)\} clips in the queue, not just the \$\{shown\} you can see\./);
  assert.match(RENDER, /Download will take the \$\{chosen\.length\.toLocaleString\("en-US"\)\} ticked clips in the queue — this view shows \$\{shown\}\./);
});

// ---- one status line, one banner ----

test("there is one status line, and nothing else on the page is a live region", () => {
  assert.match(INDEX, /<p id="status" class="status" role="status" aria-live="polite"><\/p>/);
  // The mirror at the foot of the queue, and the cap notice beside the links box, are both gone.
  assert.doesNotMatch(INDEX, /id="status-mirror"|id="cap-notice"/);
  // The drawer's "Saved" note is the one exception, and it has to be: while the drawer is open the
  // status line is behind a backdrop, so a confirmation the user can't see isn't a confirmation.
  assert.match(INDEX, /id="drawer-saved" class="drawer-saved" aria-live="polite"/);
  // Exactly two, and they're the two above: a third live region means a screen reader hearing the
  // same change twice, or hearing a heading it didn't ask about.
  assert.deepEqual(
    [...INDEX.matchAll(/aria-live="polite"/g)].length,
    2,
    "the status line and the drawer's Saved note are the only live regions",
  );
});

test("the cap warning lives in the banner, not the status line", () => {
  // It used to go out through `setStatus`, so the next sentence the page wrote erased it — usually a
  // size probe finishing a second later.
  assert.match(QUEUE, /if \(op\.op === "add" && answer\.dropped\) setCapNotice\(answer\.dropped\);/);
  assert.doesNotMatch(QUEUE, /setStatus\(droppedSentence/, "the status line is no longer where it goes");
  assert.match(RENDER, /function setCapNotice\(dropped\) \{[\s\S]*reportProblem\(\n\s*"cap",/);
});

test("the cap warning is only cleared once the list is back under the ceiling", () => {
  // Hiding it on any render would erase it again as soon as anything repainted, which is the bug.
  assert.match(RENDER, /if \(total < MAX_CARDS && saveMode !== "cancel"\) setCapNotice\(0\);/, "it goes away when the grid drops under the cap");
  // And not while a batch owns the grid: `state.clips` is the batch's work list then, so `total` is
  // the clips the user ticked, not the queue — and a batch runs size probes, each of which repaints
  // the summary, so the first one to land would erase a warning about clips the user never got.
  //
  // And that check runs before the empty-list return, so clearing the queue clears it too.
  const summary = RENDER.slice(RENDER.indexOf("function updateSummary()"));
  assert.ok(
    summary.indexOf("if (total < MAX_CARDS") < summary.indexOf("elements.summaryText.textContent = summaryLine("),
    "the check precedes the summary being written",
  );
});

test("the ceiling counts the queue and the done list together", () => {
  // The server caps the two lists as one, so a page that only counted the queue would keep adding
  // long past the point where the server has started dropping clips.
  assert.match(RENDER, /const total = state\.clips\.length \+ state\.done\.length;/);
});

test("problems are keyed, so two independent ones can't clear each other", () => {
  // A write that didn't land and a queue over the ceiling are both true at once. A single boolean
  // "show the banner" would let whichever resolved first hide the one that's still true.
  assert.match(RENDER, /const problems = new Map\(\);/);
  assert.match(RENDER, /function reportProblem\(key, message\) \{[\s\S]*problems\.set\(key, message\);/);
  assert.match(RENDER, /function resolveProblem\(key\) \{\n\s*if \(!problems\.delete\(key\)\) return;/);
  assert.match(RENDER, /const first = problems\.values\(\)\.next\(\)\.value;/);
  // The banner is `role="alert"` and dismissible, and dismissing it doesn't forget the problem — it
  // just stops showing it until the next one arrives.
  assert.match(INDEX, /<div id="error-banner" class="banner" role="alert" hidden>/);
  assert.match(INDEX, /id="error-banner-dismiss" class="btn-plain icon-button" type="button" aria-label="Dismiss"/);
  assert.match(RENDER, /elements\.errorBannerDismiss\.onclick = \(\) => \{\n\s*dismissed = true;/);
});

test("a write the server refused goes to the banner as well as the status line", () => {
  // "Your queue isn't saved yet" is still true a minute later, and it's exactly the sort of
  // thing the next sentence — usually a size probe finishing — used to erase.
  assert.match(MAIN, /setStatus: reportWriteFailure,/);
  assert.match(MAIN, /function reportWriteFailure\(message\) \{\n\s*setStatus\(message\);\n\s*reportProblem\("writes", message\);/);
  // A successful read of the queue is the evidence the problem has gone.
  assert.match(MAIN, /resolveProblem\("writes"\);/);
  // Same for the draft and the settings: both report through the banner, and the settings' problem is
  // resolved by the next write the server accepts.
  assert.match(MAIN, /reportProblem\("draft", message\);/);
  assert.match(MAIN, /reportProblem\("settings", message\);/);
  assert.match(MAIN, /resolveProblem\("settings"\);/);
});

// ---- the done list ----

test("the record is its own panel, always on the page, folded up by default", () => {
  // Its own panel, not a block inside the queue's: the record is a list you go to, and it used to
  // hide itself until the first file landed, which made the page's shape change under you and made the
  // record read as a footnote of the queue. So the section carries `.panel` and is never hidden.
  assert.match(INDEX, /<section class="panel done" id="done-section" aria-label="Done this session">/);
  assert.doesNotMatch(INDEX, /<section class="panel done"[^>]*hidden/, "the panel itself is never hidden");
  // It sits after the queue's panel, not inside it.
  const queue = INDEX.indexOf('id="queue"');
  const done = INDEX.indexOf('id="done-section"');
  assert.ok(queue < done, "the record sits below the queue");
  // Only the body starts hidden: opening the fold is still a choice, and the queue is what the user
  // works on, so a record of every saved clip shouldn't push it off the screen.
  assert.match(INDEX, /<div id="done-body" class="done-body" hidden>/);
  assert.match(INDEX, /id="done-toggle"[^>]*aria-expanded="false"[^>]*aria-controls="done-body"/);
  assert.match(INDEX, /Done this session/);
});

test("an empty record says so instead of vanishing", () => {
  // The panel is there before anything has downloaded, so it needs a line explaining the emptiness —
  // otherwise opening the fold on a fresh server shows a heading and nothing else. The shipped markup
  // is in this empty shape (the server swaps it toward the populated one when there's a record — see
  // src/http/boot-state.js), so the empty line is the one that isn't hidden on disk.
  assert.match(INDEX, /<p id="done-empty" class="done-hint">/);
  assert.doesNotMatch(INDEX, /<p id="done-empty" class="done-hint" hidden>/);
  assert.match(RENDER, /doneEmpty: document\.getElementById\("done-empty"\),/);
  assert.match(RENDER, /elements\.doneEmpty\.hidden = total !== 0;/);
  // And the header and rows go with it, so an empty record isn't a bare column of headings.
  assert.match(RENDER, /elements\.doneHead\.hidden = total === 0;/);
  assert.match(RENDER, /elements\.doneList\.hidden = total === 0;/);
});

test("the done section remembers whether the user left it open", () => {
  // A reload shouldn't fold away a section the user had open. The renderer reads the flag from
  // `sessionStorage` (handed in, so it's testable without a browser) and paints the fold before the
  // first render, so the section isn't drawn shut for a frame.
  assert.match(RENDER, /export function createRenderer\(\{ state, storage = globalThis\.sessionStorage \}\)/);
  assert.match(RENDER, /let doneOpen = readDoneOpen\(\);/);
  assert.match(RENDER, /storage\.getItem\(DONE_OPEN_KEY\) === "1"/);
  assert.match(RENDER, /paintDoneOpen\(\);/);
  // Every press is written. The write used to be guarded because an emptied record snapped the fold
  // shut, and that collapse had to be kept from overwriting a preference the user never made; the
  // panel stays put whatever the record holds, so a press is always the user's own.
  assert.match(RENDER, /function setDoneOpen\(open\) \{[\s\S]*?try \{\n\s*storage\.setItem\(DONE_OPEN_KEY, open \? "1" : "0"\);/);
  assert.doesNotMatch(RENDER, /if \(open \|\| state\.done\.length > 0\)/, "…and the guard that was there for the auto-collapse is gone");
  // So is the auto-collapse itself.
  assert.doesNotMatch(RENDER, /setDoneOpen\(false\);/, "nothing collapses the fold but the user");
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
  // No tick box: the done list shares the queue's row builder, and the difference between the two is
  // exactly two cells. "Download again" is spelled out because the internal name means nothing to a user.
  assert.match(RENDER, /const again = makeElement\("button", "btn-plain row-again", "Download again"\);/);
  assert.match(RENDER, /again\.onclick = \(\) => doneAction\("download-again", clip\);/);
  assert.match(RENDER, /mode === "done" \? `Remove \$\{clip\.title \|\| "this clip"\} from the done list` : `Remove \$\{clip\.title \|\| "this clip"\} from the queue`/);
  // The second dim line is the name the file actually got, not the game/uploader line.
  assert.match(RENDER, /if \(mode === "done"\) return clip\.savedAs \|\| "";/);
});

// ---- a failed clip in the queue ----

test("a failed clip says so on its own row, not only in the summary", () => {
  // The summary's "· 3 failed" tells you there's a problem; the row tells you *which* one. Both are
  // needed because the failed clips may be on another page of the list, and a user who can't see which
  // clips failed has no way to know whether pressing Download again is worth the wait.
  assert.match(RENDER, /entry\.row\.classList\.toggle\("failed", state === "failed"\);/);
  assert.match(RENDER, /entry\.badge\.className = `badge badge-\$\{state\}`;/);
  // The message itself is shown when the server had one, because "it failed" is not an explanation.
  assert.match(RENDER, /entry\.reason\.hidden = !reason;/);
  assert.match(RENDER, /const reason = makeElement\("span", "row-reason"\);/);
  // The raw server text is kept in the title, so the friendly sentence is a translation rather than a
  // replacement.
  assert.match(RENDER, /entry\.reason\.setAttribute\("title", clip\.failedMessage \|\| reason\);/);
});

test("a failed clip's row can be retried on its own", () => {
  // "Retry N failed" only shows under the Failed state filter, so a lone failure in an "All" view had no way
  // to be retried without taking the whole queue. The row carries its own "Try again", built like
  // "Ask again" and painted only for a queue row whose last batch failed.
  assert.match(RENDER, /const retryDownloadBtn = makeElement\("button", "btn-plain row-again", "Try again"\);/);
  assert.match(RENDER, /retryDownloadBtn\.onclick = \(\) => retryDownload\(clip\);/);
  // Painted from the failure flag, and it wins over "Ask again" so the fixed action column never holds
  // two word buttons at once.
  assert.match(RENDER, /const retryable = entry\.mode === "queue" && clip\.failed === true;/);
  assert.match(RENDER, /entry\.retryDownload\.hidden = !retryable;/);
  assert.match(RENDER, /entry\.retryLink\.hidden = !askable \|\| retryable;/);
  // The page wires it to a batch that takes just that clip.
  const main = fs.readFileSync(path.join(PUBLIC_DIR, "js", "main.js"), "utf8");
  assert.match(main, /onRetryDownload\(\(clip\) => void save\.startSave\(\[clip\]\)\);/);
});

test("the row treatment is in the stylesheet the page loads", () => {
  const CSS = fs.readFileSync(path.join(PUBLIC_DIR, "css", "queue.css"), "utf8");
  assert.match(CSS, /\.row\.failed\b/);
  assert.match(CSS, /\.badge-failed\b/);
  assert.match(CSS, /\.row-reason\b/);
  assert.match(CSS, /\.state-filter-failed\b/);
  assert.match(CSS, /\.bulk-bar\b/);
  assert.match(CSS, /\.finished\b/);
});

// ---- the tick hint doesn't overwrite a more useful message ----

test("the tick hint tracks the selection instead of being written once", () => {
  // The bug: the hint was armed by a flag and spent once, so after unticking everything the line read
  // "Tick at least one clip to download." and stayed there even after the user ticked clips back on —
  // and the "will take the N ticked clips" filter hint, guarded by `!statusText.textContent`, never
  // refreshed either. So both hints are now derived from the current selection on every pass: they
  // refresh when it changes and clear when they stop applying.
  //
  // The line is shared with job progress and one-off results, so `syncSelection` may only write or
  // clear it when it's empty, when it already holds a hint it wrote (`selectionHint`), or when the
  // user has just unticked everything. That's what keeps a size probe or poll from clobbering
  // "Added 112 clips" while still letting the hint keep up with the ticks.
  assert.match(RENDER, /let selectionHint = "";/, "the last hint this function wrote is tracked");
  // The untick is still armed in the two places a tick can be cleared (a row's box, and the header's
  // Select-all), so a fresh untick can outrank a passive message even when the line isn't ours.
  assert.match(RENDER, /if \(!value\) markUntick\(\);/, "a row's untick arms it");
  assert.match(RENDER, /if \(!selected && state\.clips\.length\) untickJustHappened = true;/, "the header's untick arms it");
  const sync = RENDER.slice(RENDER.indexOf("function syncSelection()"), RENDER.indexOf("/** Shows the bar's main button"));
  assert.match(sync, /let hint = "";/, "the hint is recomputed from scratch each pass");
  assert.match(sync, /if \(chosen\.length === 0 && total\) \{\n\s*hint = "Tick at least one clip to download\.";/, "…including the tick hint");
  assert.match(sync, /const ours = elements\.statusText\.textContent === "" \|\| elements\.statusText\.textContent === selectionHint;/, "…and it only touches a line it owns or that's empty");
  assert.match(sync, /if \(hint && \(ours \|\| untickJustHappened\)\) \{/, "a fresh untick can still outrank a passive message");
  assert.match(sync, /} else if \(ours && selectionHint\) \{/, "a hint that stopped applying is cleared");
});

// ---- a disabled bar button says why ----

test("a bar button disabled by a running job explains itself", () => {
  // A disabled control is a mystery when the screen never says why: "Clear queue" greyed beside a live
  // "Cancel fetch" reads as a broken button, not as a queue still being written. The reason is spoken,
  // not hovered: `aria-description` is what a screen reader says after the label, and it's the only
  // channel that works at all, because a disabled button is skipped by tab.
  assert.match(RENDER, /const fetchLocked = fetching \|\| fetchActive;[\s\S]*const why = fetchLocked \? "Stop the fetch first" : busy \? "Stop the download first" : "";/);
  assert.match(RENDER, /button\.setAttribute\("aria-description", why\);/);
  // Only a button that's actually disabled gets the reason — "Select all" is locked by a save but not a
  // fetch, so a blanket sentence would have it claim a job that isn't running.
  assert.match(RENDER, /if \(why && button\.disabled\) \{/);
  // And it's cleared when nothing runs, so a pressable button doesn't keep saying it isn't.
  assert.match(RENDER, /\} else \{\n\s*button\.removeAttribute\("aria-description"\);\n\s*\}/);
  // `syncSelection` routes through `syncBarLocks`, so the reason can't go stale behind a state change.
  const sync = RENDER.slice(RENDER.indexOf("function syncSelection()"), RENDER.indexOf("/** Shows the bar's main button"));
  assert.match(sync, /syncBarLocks\(\);/);
});
