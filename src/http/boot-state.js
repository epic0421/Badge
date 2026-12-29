// @ts-check

import { TIMEZONE } from "../config.js";
import { getDraft } from "../routes/draft.js";
import { filenameSettings } from "../settings/filename-settings.js";
import { queueStore } from "../queue/store.js";
import { phaseOf, runningJob as runningAddJob } from "../jobs/add-jobs.js";
import { runningJob as runningSaveJob } from "../jobs/download-jobs.js";
import { renderBootRows, renderBootPager } from "./boot-rows.js";
import {
  FINISHED_DIRECTORY_MESSAGE,
  MIN_LINK_ROWS,
  downloadLabel,
  finishedSummary,
  isWritingPhase,
  linkRows,
  progressLabel,
  summaryLine,
  templateExample,
} from "../../shared/boot-state.js";

/** @type {Record<string, string>} */
const ESCAPED = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

/**
 * Makes `value` safe to put between tags.
 *
 * None of the injected strings can hold markup today — the template sentence is built from a fixed
 * sample clip and a validated settings shape, and the rest are numbers, unit names, or fixed copy —
 * but they are all derived from things a user can edit, and this is the one place they reach the page
 * as HTML rather than as `textContent`.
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
  const addJob = runningAddJob();
  const saveJob = runningSaveJob();
  const jobProgress = saveJob ? saveProgress(saveJob) : addProgress(addJob);
  const failed = cards.filter((clip) => clip?.failed === true).length;
  const chosen = cards.filter((clip) => clip?.selected !== false).length;
  const finished = done.length > 0 && chosen === 0;
  return {
    now: now.toISOString(),
    draft: getDraft(),
    rows: linkRows(getDraft()),
    template: templateExample(filenameSettings.get(), TIMEZONE, now),
    summary: summaryLine(cards, done.length),
    label: downloadLabel(cards),
    hasDone: done.length > 0,
    queueRows: renderBootRows(cards, "queue"),
    doneRows: renderBootRows(done, "done"),
    queuePager: renderBootPager(cards.length),
    donePager: renderBootPager(done.length),
    doneCount: done.length ? `(${done.length.toLocaleString("en-US")})` : "",
    finished: finished
      ? { summary: finishedSummary(done, failed), directory: FINISHED_DIRECTORY_MESSAGE, failed }
      : null,
    addPhase: phaseOfOrNull(addJob),
    saveRunning: Boolean(saveJob),
    status: jobProgress?.status ?? "",
    progress: jobProgress?.progress ?? null,
  };
}

/** The running add job's phase, or null when nothing is adding. */
/** @param {ReturnType<typeof runningAddJob>} job @returns {string | null} */
function phaseOfOrNull(job) {
  if (!job || job.state !== "running") return null;
  const phase = phaseOf(job);
  return phase === "done" ? null : phase;
}

/**
 * @param {ReturnType<typeof runningAddJob>} job
 * @returns {{ status: string, progress: { caption: string, fraction: number | "indeterminate" } } | null}
 */
function addProgress(job) {
  if (!job) return null;
  const phase = phaseOf(job);
  if (phase === "resolving" || phase === "sizing") {
    const label = phase === "resolving" ? "Looking up clip links" : "Checking file sizes";
    const total = phase === "resolving" ? job.urls.length : job.sizes.length;
    const pending = phase === "resolving"
      ? Math.max(0, job.urls.length - job.urlCursor)
      : Math.max(0, job.sizes.length - job.sizeCursor);
    const done = Math.max(0, total - pending);
    const fraction = total ? done / total : 0;
    return {
      status: `${label}…`,
      progress: {
        caption: `${label} ${done} of ${total} · running on the server, safe to close this tab`,
        fraction: fraction === 0 ? "indeterminate" : fraction,
      },
    };
  }
  const added = job.discard ? 0 : job.added;
  return {
    status: `Reading Medal links… ${added} clip${added === 1 ? "" : "s"} so far`,
    progress: {
      caption: "Medal's pages are still arriving — a profile's feed has no length, so there's no total to fill against yet",
      fraction: "indeterminate",
    },
  };
}

/**
 * @param {ReturnType<typeof runningSaveJob>} job
 * @returns {{ status: string, progress: { caption: string, fraction: number } } | null}
 */
function saveProgress(job) {
  if (!job) return null;
  const finished = job.done + job.failed;
  const total = job.total;
  const active = /** @type {{ file?: string, name?: string, bytes?: number, total?: number }[]} */ ([...job.active.values()]);
  return {
    status: `Downloading ${finished} of ${total} · running on the server, safe to close this tab`,
    progress: {
      caption: progressLabel(finished, total, active),
      fraction: total ? finished / total : 1,
    },
  };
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

/** @param {string} out @param {"queue" | "done"} kind @param {{ show: boolean, info: string, pages: string, prevDisabled: boolean, nextDisabled: boolean }} pager */
function applyBootPager(out, kind, pager) {
  if (!pager.show) return out;
  const done = kind === "done";
  const nav = done ? "done-pager" : "pager";
  const info = done ? "done-pager-info" : "pager-info";
  const pages = done ? "done-pager-pages" : "pager-pages";
  const prev = done ? "done-pager-prev" : "pager-prev";
  const next = done ? "done-pager-next" : "pager-next";
  const label = done ? "Done list pages" : "Queue pages";
  out = swap(out, `<nav id="${nav}" class="pager" aria-label="${label}" hidden>`, `<nav id="${nav}" class="pager" aria-label="${label}">`);
  out = swap(out, `<p id="${info}" class="pager-info"></p>`, `<p id="${info}" class="pager-info">${escapeHtml(pager.info)}</p>`);
  out = swap(out, `<div id="${pages}" class="pager-pages" role="group" aria-label="Go to page"></div>`, `<div id="${pages}" class="pager-pages" role="group" aria-label="Go to page">${pager.pages}</div>`);
  if (pager.prevDisabled) {
    out = swap(out, `<button id="${prev}" class="btn-plain pager-nav" type="button">`, `<button id="${prev}" class="btn-plain pager-nav" type="button" disabled>`);
  }
  if (pager.nextDisabled) {
    out = swap(out, `<button id="${next}" class="btn-plain pager-nav" type="button">`, `<button id="${next}" class="btn-plain pager-nav" type="button" disabled>`);
  }
  return out;
}

/**
 * `html` with the boot state in it.
 *
 * `state` defaults to the live one so `static.js` has a one-line call; tests pass their own.
 *
 * @param {string} html
 * @param {ReturnType<typeof bootState>} [state]
 * @param {string} [nonce]
 */
export function applyBootState(html, state = bootState(), nonce = "") {
  let out = html;
  const addPhase = state.addPhase === "done" ? null : state.addPhase;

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

  if (state.status) {
    out = swap(
      out,
      '<p id="status" class="status" role="status" aria-live="polite"></p>',
      `<p id="status" class="status" role="status" aria-live="polite">${escapeHtml(state.status)}</p>`,
    );
  }

  if (state.progress) {
    const { caption, fraction } = state.progress;
    const indeterminate = fraction === "indeterminate";
    const bounded = fraction === "indeterminate" ? 0 : Math.min(Math.max(fraction, 0), 1);
    const percent = indeterminate ? "" : `${Math.round(bounded * 100)}%`;
    const fillClass = indeterminate ? "progress-fill progress-fill--indeterminate" : "progress-fill";
    out = swap(out, '<div id="progress" class="progress" hidden>', '<div id="progress" class="progress">');
    out = swap(
      out,
      '<p id="progress-caption" class="progress-caption"></p>',
      `<p id="progress-caption" class="progress-caption">${escapeHtml(caption)}</p>`,
    );
    out = swap(
      out,
      '<div id="progress-fill" class="progress-fill" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0"></div>',
      `<div id="progress-fill" class="${fillClass}" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Math.round(bounded * 100)}"></div>`,
    );
    out = swap(
      out,
      '<span id="progress-percent" class="progress-percent"></span>',
      `<span id="progress-percent" class="progress-percent">${percent}</span>`,
    );
    if (!indeterminate) {
      const styleNonce = nonce || "%%CSP_NONCE%%";
      const width = (bounded * 100).toFixed(2);
      out = swap(
        out,
        `<style id="boot-progress-style" nonce="${styleNonce}"></style>`,
        `<style id="boot-progress-style" nonce="${styleNonce}">#progress-fill { width: ${width}%; }</style>`,
      );
    }
  }

  if (state.finished) {
    const { summary, directory, failed } = state.finished;
    out = swap(out, '<div id="finished" class="finished" hidden>', '<div id="finished" class="finished">');
    out = swap(out, '<p id="finished-summary" class="finished-summary"></p>', `<p id="finished-summary" class="finished-summary">${escapeHtml(summary)}</p>`);
    out = swap(out, '<p id="finished-dir" class="finished-dir"></p>', `<p id="finished-dir" class="finished-dir">${escapeHtml(directory)}</p>`);
    out = swap(out, '<div id="empty" class="empty">', '<div id="empty" class="empty" hidden>');
    if (failed) {
      out = swap(
        out,
        '<button id="finished-retry" class="btn ghost" type="button" hidden></button>',
        `<button id="finished-retry" class="btn ghost" type="button">Retry ${failed} failed</button>`,
      );
    }
  }

  if (state.queueRows) {
    out = swap(out, '<div id="clips" class="rows" hidden></div>', `<div id="clips" class="rows">${state.queueRows}</div>`);
    out = swap(out, '<div id="list-head" class="list-head" hidden>', '<div id="list-head" class="list-head">');
    out = swap(out, '<div id="filters" class="filters" hidden>', '<div id="filters" class="filters">');
    out = swap(out, '<div id="empty" class="empty">', '<div id="empty" class="empty" hidden>');
  }
  if (state.doneRows) {
    out = swap(out, '<div id="done-list" class="rows" hidden></div>', `<div id="done-list" class="rows">${state.doneRows}</div>`);
    out = swap(out, '<div id="done-head" class="list-head" hidden>', '<div id="done-head" class="list-head">');
  }
  if (state.doneCount) {
    out = swap(out, '<span id="done-count" class="done-count"></span>', `<span id="done-count" class="done-count">${escapeHtml(state.doneCount)}</span>`);
  }

  if (state.hasDone) {
    out = swap(out, '<p id="done-hint" class="done-hint" hidden>', '<p id="done-hint" class="done-hint">');
    out = swap(out, '<p id="done-empty" class="done-hint">', '<p id="done-empty" class="done-hint" hidden>');
    out = swap(out, '<div id="done-head" class="list-head" hidden>', '<div id="done-head" class="list-head">');
    out = swap(out, '<div id="done-list" class="rows" hidden></div>', '<div id="done-list" class="rows"></div>');
  }

  if (addPhase) {
    out = swap(out, '<meta name="badge:running-add" content="">', `<meta name="badge:running-add" content="${escapeHtml(addPhase)}">`);
  }
  if (state.saveRunning) {
    out = swap(out, '<meta name="badge:running-save" content="">', '<meta name="badge:running-save" content="running">');
  }

  if (addPhase && isWritingPhase(addPhase)) {
    out = swap(out, 'autocomplete="off"></textarea>', 'autocomplete="off" disabled></textarea>');
  }
  if (addPhase) {
    out = swap(out, '<button id="cancel-fetch-button" class="btn danger" type="button" hidden>', '<button id="cancel-fetch-button" class="btn danger" type="button">');
    out = swap(out, '<button id="download-button" class="btn primary" type="button" disabled>', '<button id="download-button" class="btn primary" type="button" disabled hidden>');
  }

  if (state.draft) out = swap(out, "</textarea>", `${escapeHtml(state.draft)}</textarea>`);
  if (state.queuePager) out = applyBootPager(out, "queue", state.queuePager);
  if (state.donePager) out = applyBootPager(out, "done", state.donePager);

  return out;
}
