// @ts-check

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
    hasDone: done.length > 0,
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

  if (state.now) {
    out = swap(out, '<meta name="badge:load-instant" content="">', `<meta name="badge:load-instant" content="${escapeHtml(state.now)}">`);
  }

  if (state.rows > MIN_LINK_ROWS) {
    out = swap(out, 'id="links" rows="5"', `id="links" rows="${state.rows}"`);
  }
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

  if (state.label && state.label !== "Download") {
    out = swap(out, '<span id="download-label">Download</span>', `<span id="download-label">${escapeHtml(state.label)}</span>`);
  }

  if (state.hasDone) {
    out = swap(out, '<p id="done-hint" class="done-hint" hidden>', '<p id="done-hint" class="done-hint">');
    out = swap(out, '<p id="done-empty" class="done-hint">', '<p id="done-empty" class="done-hint" hidden>');
    out = swap(out, '<div id="done-head" class="list-head" hidden>', '<div id="done-head" class="list-head">');
    out = swap(out, '<div id="done-list" class="rows" hidden></div>', '<div id="done-list" class="rows"></div>');
  }

  if (state.addPhase) {
    out = swap(out, '<meta name="badge:running-add" content="">', `<meta name="badge:running-add" content="${escapeHtml(state.addPhase)}">`);
  }
  if (state.saveRunning) {
    out = swap(out, '<meta name="badge:running-save" content="">', '<meta name="badge:running-save" content="running">');
  }

  if (state.addPhase && isWritingPhase(state.addPhase)) {
    out = swap(out, 'autocomplete="off"></textarea>', 'autocomplete="off" disabled></textarea>');
  }
  if (state.addPhase) {
    out = swap(out, '<button id="cancel-fetch-button" class="btn danger" type="button" hidden>', '<button id="cancel-fetch-button" class="btn danger" type="button">');
    out = swap(out, '<button id="download-button" class="btn primary" type="button" disabled>', '<button id="download-button" class="btn primary" type="button" disabled hidden>');
  }

  if (state.draft) out = swap(out, "</textarea>", `${escapeHtml(state.draft)}</textarea>`);

  return out;
}
