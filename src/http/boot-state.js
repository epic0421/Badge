// @ts-check
// index.html, with the answers the server already knows written into it, so the browser's first paint
// is already the settled page rather than an empty one the module script corrects a frame later —
// every such correction is a layout shift. The server holds the draft text, the filename settings and
// the queue (pending clips and the done record), so it can answer without a round trip.
//
// The substitutions are string swaps against the markup as it exists on disk, not markers in it. That
// keeps index.html readable — it still says what the page looks like with nothing in it, which is what
// the markup tests and a human reading the file both expect — and it means an empty server sends the
// file out byte-for-byte unchanged.
//
// The cost is that a markup edit can silently stop a swap matching. `test/server/boot-state.test.js`
// asserts every swap still lands.

import { TIMEZONE } from "../config.js";
import { getDraft } from "../routes/draft.js";
import { filenameSettings } from "../settings/filename-settings.js";
import { queueStore } from "../queue/store.js";
import { phaseOf, runningJob as runningAddJob } from "../jobs/add-jobs.js";
import { runningJob as runningSaveJob } from "../jobs/download-jobs.js";
import {
  MIN_LINK_ROWS,
  downloadLabel,
  isWritingPhase,
  linkRows,
  summaryLine,
  templateExample,
} from "../../shared/boot-state.js";

/** @type {Record<string, string>} */
const ESCAPED = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

/**
 * Makes `value` safe to put between tags.
 *
 * None of the four injected strings can hold markup today — the template sentence is built from a
 * fixed sample clip and a validated settings shape, and the rest are numbers and unit names — but
 * they are all derived from things a user can edit, and this is the one place they reach the page as
 * HTML rather than as `textContent`.
 *
 * @param {unknown} value
 */
function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (char) => ESCAPED[char]);
}

/**
 * What the first paint should say.
 *
 * Read from the live stores on every request rather than cached: the queue and the draft change
 * between loads, and a stale first paint is the thing this file exists to prevent.
 *
 * `now` is the one instant the page is named at. It is stamped into the served HTML (see the meta
 * swap in `applyBootState`) and the browser reads it back rather than asking its own clock, so the
 * sentence the server paints and the one the renderer writes a moment later name the same second —
 * two clocks read seconds apart make the seconds digit tick on a slow load.
 */
export function bootState(now = new Date()) {
  const cards = queueStore.get();
  const done = queueStore.getDone();
  return {
    now: now.toISOString(),
    draft: getDraft(),
    rows: linkRows(getDraft()),
    template: templateExample(filenameSettings.get(), TIMEZONE, now),
    summary: summaryLine(cards, done.length),
    label: downloadLabel(cards),
    // Whether the record has anything in it. The renderer decides which of the record's four pieces
    // show from this one number; without it, a refresh with the fold open paints a populated record
    // and swaps to the empty line (or the other way round) a frame later.
    hasDone: done.length > 0,
    // Which jobs the server is busy with, if any. A job outlives a page: reload mid-fetch and the
    // work carries on, so the controls have to be locked from the first frame. The renderer only
    // learns the answer after `resumeRunningJobs()` has asked, and until then the store says "idle",
    // which unlocks everything the served markup had correctly locked. See the two meta swaps.
    addPhase: phaseOfOrNull(runningAddJob()),
    saveRunning: Boolean(runningSaveJob()),
  };
}

/** The running add job's phase, or null when nothing is adding. */
/** @param {ReturnType<typeof runningAddJob>} job */
function phaseOfOrNull(job) {
  return job ? phaseOf(job) : null;
}

/**
 * Replaces `from` with `to`, but only if `from` is still there.
 *
 * The replacement is a function, not a string: `String.replace` expands `$&`, `$'` and `` $` `` inside
 * a string replacement, so a value carrying one of those sequences would splice part of the document
 * into itself. None of the injected values can hold one today — they're numbers, unit names, and text
 * that `escapeHtml` has already turned `&` into `&amp;` — but a swap that is safe only because of what
 * its callers happen to pass is a trap for the next one.
 */
/**
 * @param {string} html
 * @param {string} from
 * @param {string} to
 */
function swap(html, from, to) {
  return html.includes(from) ? html.replace(from, () => to) : html;
}

/**
 * `html` with the boot state in it.
 *
 * `state` defaults to the live one so `static.js` has a one-line call; tests pass their own.
 *
 * @param {string} html
 * @param {ReturnType<typeof bootState>} [state]
 */
export function applyBootState(html, state = bootState()) {
  let out = html;

  // The instant the page was named at, for the browser to reuse instead of asking its own clock. It
  // ships empty, so a fresh server with no boot state sends the file out unchanged. See `bootState`.
  if (state.now) {
    out = swap(out, '<meta name="badge:load-instant" content="">', `<meta name="badge:load-instant" content="${escapeHtml(state.now)}">`);
  }

  // The links box is sized by its `rows` attribute and nothing else, so the server can size it for
  // the saved draft without measuring anything. Five rows is what the file ships with.
  if (state.rows > MIN_LINK_ROWS) {
    out = swap(out, 'id="links" rows="5"', `id="links" rows="${state.rows}"`);
  }
  // The draft is text, not markup: escape it before putting it between the textarea's tags. Doing
  // this at the closing tag keeps the row-count and disabled substitutions independent of its value.
  if (state.draft) out = swap(out, "</textarea>", `${escapeHtml(state.draft)}</textarea>`);

  // The sentence under the queue, and the row it occupies. `setFilenameTemplate` in the renderer
  // writes the same sentence from the same helper, so the two agree whenever the browser's time zone
  // matches the server's, and differ only in digits when it doesn't.
  if (state.template) {
    out = swap(out, '<p id="template-line" class="template-line" hidden>', '<p id="template-line" class="template-line">');
    out = swap(
      out,
      '<span id="template-text"></span>',
      `<span id="template-text">Files are named like ${escapeHtml(state.template)}.mp4</span>`,
    );
  }

  if (state.summary) {
    out = swap(out, '<p id="summary" class="summary-line"></p>', `<p id="summary" class="summary-line">${escapeHtml(state.summary)}</p>`);
  }

  // The button ships reading "Download", which is what it says when nothing is selected.
  if (state.label && state.label !== "Download") {
    out = swap(out, '<span id="download-label">Download</span>', `<span id="download-label">${escapeHtml(state.label)}</span>`);
  }

  // The record ships in its empty shape — the "Nothing has been saved" line showing, the
  // "Download again / Clear done list" hint, the column header and the rows container all hidden —
  // because that's the state a fresh server is in, and it's the same convention the rest of the file
  // follows: ship the empty page, swap toward the populated one. When there is a record, the server
  // reveals the three pieces and hides the empty line, mirroring the four `hidden` assignments in
  // `renderDone`. Without this, a refresh with the fold open paints an empty record and the renderer
  // swaps it to the populated one a frame later — a visible flicker.
  if (state.hasDone) {
    out = swap(out, '<p id="done-hint" class="done-hint" hidden>', '<p id="done-hint" class="done-hint">');
    out = swap(out, '<p id="done-empty" class="done-hint">', '<p id="done-empty" class="done-hint" hidden>');
    out = swap(out, '<div id="done-head" class="list-head" hidden>', '<div id="done-head" class="list-head">');
    out = swap(out, '<div id="done-list" class="rows" hidden></div>', '<div id="done-list" class="rows"></div>');
  }

  // The two jobs, named by phase rather than by a yes/no. The page has to know more than "something
  // is running": an add that has finished fetching and is only measuring sizes must not lock the
  // links box, and `isWritingPhase` in the shared module is what decides that. An idle server leaves
  // both metas empty, which is how the page tells "no job" from "job in phase X".
  if (state.addPhase) {
    out = swap(out, '<meta name="badge:running-add" content="">', `<meta name="badge:running-add" content="${escapeHtml(state.addPhase)}">`);
  }
  if (state.saveRunning) {
    out = swap(out, '<meta name="badge:running-save" content="">', '<meta name="badge:running-save" content="running">');
  }

  // The same news in the controls themselves. The metas are for the script, and the script runs after
  // the first paint — which is the moment the page is clickable, and therefore the moment a refresh
  // mid-fetch used to offer a live links box and no way to stop the job. Locking the markup is what
  // makes the first frame agree with the job.
  //
  // Only the add side is locked here, and only while cards are still arriving: the queue-side locks
  // (the row controls, "Clear queue") are the renderer's, and the renderer can't be told about them
  // before it has the queue to repaint from without wiping the summary line painted above.
  if (state.addPhase && isWritingPhase(state.addPhase)) {
    out = swap(out, 'autocomplete="off"></textarea>', 'autocomplete="off" disabled></textarea>');
  }
  if (state.addPhase) {
    // The bar's pair: a fetch has one live control, and it is the one that stops it. Mirrors
    // `syncDownloadVisibility` and `setFetchButtonMode` in the renderer.
    out = swap(out, '<button id="cancel-fetch-button" class="btn danger" type="button" hidden>', '<button id="cancel-fetch-button" class="btn danger" type="button">');
    out = swap(out, '<button id="download-button" class="btn primary" type="button" disabled>', '<button id="download-button" class="btn primary" type="button" disabled hidden>');
  }

  return out;
}
