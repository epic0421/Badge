// index.html, with the answers the server already knows written into it.
//
// The page used to ship a picture of an empty queue and let the module script correct it: the links
// box grew by a hundred and fifty pixels as the saved draft filled it, the template line appeared and
// pushed the queue down, the summary line and the Download label materialised. Every one of those
// corrections is a layout shift, and on a populated queue they added up to a score of 0.08 —
// Chromium's whole "good" budget, spent on a page refresh.
//
// The server can answer these questions without a round trip, because it holds the answers: the draft
// text, the filename settings, and the queue (both the pending clips and the done record). So it writes
// them into the HTML on the way out and the browser's first paint is already the settled page.
//
// The substitutions are string swaps against the markup as it exists on disk, not markers in it. That
// keeps index.html readable — it still says what the page looks like with nothing in it, which is what
// the markup tests and a human reading the file both expect — and it means an empty server sends the
// file out byte-for-byte unchanged.
//
// The cost is that a markup edit can silently stop a swap matching. `test/server/boot-state.test.js`
// asserts every swap still lands, so that shows up as a failing test rather than a regression in the
// page's stability.

import { TIMEZONE } from "../config.js";
import { getDraft } from "../routes/draft.js";
import { filenameSettings } from "../settings/filename-settings.js";
import { queueStore } from "../queue/store.js";
import { MIN_LINK_ROWS, downloadLabel, linkRows, summaryLine, templateExample } from "../../shared/boot-state.js";

const ESCAPED = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

/**
 * Makes `value` safe to put between tags.
 *
 * None of the four injected strings can hold markup today — the template sentence is built from a
 * fixed sample clip and a validated settings shape, and the rest are numbers and unit names — but
 * they are all derived from things a user can edit, and this is the one place they reach the page as
 * HTML rather than as `textContent`.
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
 * sentence the server paints and the one the renderer writes a moment later name the same second.
 * Without it, the two are built from clocks read seconds apart and the seconds digit ticks on a slow
 * load — the only flicker a line of pure text can still cause.
 */
export function bootState(now = new Date()) {
  const cards = queueStore.get();
  const done = queueStore.getDone();
  return {
    now: now.toISOString(),
    rows: linkRows(getDraft()),
    template: templateExample(filenameSettings.get(), TIMEZONE, now),
    summary: summaryLine(cards, done.length),
    label: downloadLabel(cards),
    // Whether the record has anything in it. The renderer decides which of the record's four pieces
    // show from this one number, and it used to be the only part of the page's shape the server left
    // for the module script to correct — so a refresh with the fold open painted a record with rows
    // and then swapped to the empty line (or the other way round) a frame later.
    hasDone: done.length > 0,
  };
}

/** Replaces `from` with `to`, but only if `from` is still there. */
function swap(html, from, to) {
  return html.includes(from) ? html.replace(from, to) : html;
}

/**
 * `html` with the boot state in it.
 *
 * `state` defaults to the live one so `static.js` has a one-line call; tests pass their own.
 */
export function applyBootState(html, state = bootState()) {
  let out = html;

  // The instant the page was named at, for the browser to reuse. It ships empty (a fresh server with
  // no boot state sends the file out unchanged, as everywhere else in this file); when there is one,
  // the browser reads it back instead of asking its own clock, so the preview and the sentence never
  // tick. See `bootState`.
  if (state.now) {
    out = swap(out, '<meta name="badge:load-instant" content="">', `<meta name="badge:load-instant" content="${escapeHtml(state.now)}">`);
  }

  // The links box is sized by its `rows` attribute and nothing else, so the server can size it for
  // the saved draft without measuring anything. Five rows is what the file ships with.
  if (state.rows > MIN_LINK_ROWS) {
    out = swap(out, 'id="links" rows="5"', `id="links" rows="${state.rows}"`);
  }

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

  return out;
}
