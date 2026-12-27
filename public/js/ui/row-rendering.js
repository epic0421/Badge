// @ts-check

import { titleCase } from "@shared/filename.js";
import { medalPageUrl } from "@shared/medal-links.js";
import { formatBytes, formatDate } from "../lib/format.js";
import { makeElement, makeIcon, makeIconButton, thumbnailUrl } from "./dom.js";
import { failureSentence } from "./status-indicators.js";

/** @typedef {import("../app/state.js").Clip} Clip */
/** @typedef {"done" | "downloading" | "failed" | "queued" | "waiting"} ClipState */

/**
 * @typedef {object} RowEntry
 * @property {HTMLDivElement} row
 * @property {"queue" | "done"} mode
 * @property {HTMLInputElement | null} checkbox
 * @property {HTMLSpanElement} sub
 * @property {HTMLSpanElement} reason
 * @property {HTMLSpanElement} sizeEl
 * @property {HTMLSpanElement} badge
 * @property {HTMLSpanElement} inlineBadge
 * @property {HTMLSpanElement} inlineSize
 * @property {HTMLDivElement} progress
 * @property {HTMLSpanElement} progressFill
 * @property {HTMLButtonElement} remove
 * @property {HTMLButtonElement} retryLink
 * @property {HTMLButtonElement} retryDownload
 * @property {HTMLSpanElement} title
 */
/** @typedef {"download-again" | "remove"} DoneAction */
/** @typedef {"selection" | "remove"} QueueChangeKind */

/** @param {Clip} clip @param {Map<number, { bytes: number, total: number }>} activeTasks @returns {ClipState} */
export function clipState(clip, activeTasks) {
  if (clip.failed === true) return "failed";
  if (typeof clip.index === "number" && activeTasks.has(clip.index)) return "downloading";
  if (clip.savedAs) return "done";
  if (!clip.url) return "waiting";
  return "queued";
}

const clipStateForClip = clipState;

/** The badge's text. Every state carries words, so colour is never the only signal. */
/** @param {Clip} clip @param {ClipState} state @param {Map<number, { bytes: number, total: number }>} activeTasks */
export function badgeText(clip, state, activeTasks) {
  if (state === "downloading") {
    const task = clip.index === undefined ? undefined : activeTasks.get(clip.index);
    const percent = task && task.total > 0 ? Math.min(100, Math.round((task.bytes / task.total) * 100)) : null;
    return percent === null ? "Downloading" : `Downloading ${percent}%`;
  }
  if (state === "failed") return "Failed";
  if (state === "done") return "Done";
  if (state === "waiting") return "Waiting for link";
  return "Queued";
}

const badgeTextForClip = badgeText;

/** @param {Clip} clip @returns {HTMLSpanElement} */
export function makeThumb(clip) {
  const box = makeElement("span", "thumb-box");
  const image = thumbnailUrl(clip.thumbnail);
  if (image) {
    const img = document.createElement("img");
    img.src = image;
    img.alt = "";
    img.loading = "lazy";
    box.append(img);
    return box;
  }
  box.append(makeIcon(["m8 5 12 7-12 7z"], 16));
  return box;
}

/**
 * The title, linking to its Medal page when we have a usable one. The text is always set through
 * `textContent`, so a title containing markup renders as the markup it is.
 */
/** @param {Clip} clip @returns {HTMLSpanElement} */
export function makeTitle(clip) {
  const title = makeElement("span", "row-title");
  const pageUrl = medalPageUrl(clip.link);
  if (!pageUrl) {
    title.textContent = clip.title || clip.link || "Untitled clip";
    title.setAttribute("title", clip.title || clip.link || "");
    return title;
  }
  const link = makeElement("a", null, clip.title || clip.link || "Untitled clip");
  link.href = pageUrl;
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  link.title = clip.title || clip.link || "";
  title.append(link);
  title.setAttribute("title", clip.title || clip.link || "");
  return title;
}

/** The dim second line: game · uploader · date, or the saved filename in the done list. */
/** @param {Clip} clip @param {"queue" | "done"} mode */
export function subLine(clip, mode) {
  if (mode === "done") return clip.savedAs || "";
  return [clip.game ? titleCase(clip.game) : "", clip.username || "", formatDate(clip.date)].filter(Boolean).join(" · ");
}

/**
 * Builds and repaints rows for both lists. The main renderer supplies the shared state and callbacks;
 * this module owns the row map and all row DOM work.
 *
 * @param {{
 *   state: { clips: Clip[] },
 *   elements: {
 *     listHead: HTMLDivElement | null,
 *     clipsList: HTMLDivElement | null,
 *     doneHead: HTMLDivElement | null,
 *     doneList: HTMLDivElement | null,
 *   },
 *   activeTasks: Map<number, { bytes: number, total: number }>,
 *   getBusy: () => boolean,
 *   markUntick: () => void,
 *   render: () => void,
 *   syncSelection: () => void,
 *   queueChanged: (kind: QueueChangeKind, changed: Clip[] | Clip) => void,
 *   askAgain: (clip: Clip) => void,
 *   retryDownload: (clip: Clip) => void,
 *   doneAction: (action: DoneAction, clip: Clip) => void,
 * }} options
 */
export function createRowRenderer({
  state,
  elements,
  activeTasks,
  getBusy,
  markUntick,
  render,
  syncSelection,
  queueChanged,
  askAgain,
  retryDownload,
  doneAction,
}) {
  const isBusy = getBusy;
  /** @type {Map<Clip, RowEntry>} */
  const rows = new Map();

  /** @param {Clip} clip @returns {ClipState} */
  function clipState(clip) {
    return clipStateForClip(clip, activeTasks);
  }

  /** @param {Clip} clip @param {ClipState} state */
  function badgeText(clip, state) {
    return badgeTextForClip(clip, state, activeTasks);
  }

  /**
   * Builds one row, for either list.
   *
   * `mode` is "queue" or "done", and it changes exactly two things: the first cell (a tick box, or
   * nothing — the column stays so the two lists line up) and the last (a remove button, or "Download
   * again" plus one). Everything else is the same clip and the same cells.
   */
  /**
   * @param {Clip} clip
   * @param {"queue" | "done"} mode
   * @returns {HTMLDivElement}
   */
  function renderRow(clip, mode) {
    const row = makeElement("div", "row");
    row.dataset.state = clipState(clip);

    const checkbox = mode === "queue" ? makeCheck(clip, row) : null;
    const selectCell = makeElement("span", "cell cell-select");
    if (checkbox) selectCell.append(checkbox);

    const thumbCell = makeElement("span", "cell cell-thumb");
    thumbCell.append(makeThumb(clip));

    const textCell = makeElement("span", "cell cell-text");
    const title = makeTitle(clip);
    const sub = makeElement("span", "row-sub");
    const reason = makeElement("span", "row-reason");
    reason.hidden = true;
    const inline = makeElement("span", "row-inline");
    const inlineBadge = makeElement("span", "badge");
    const inlineSize = makeElement("span", "row-size");
    inline.append(inlineBadge, inlineSize);
    textCell.append(title, sub, inline, reason);

    const sizeCell = makeElement("span", "cell cell-size");
    const sizeEl = makeElement("span", "row-size");
    sizeCell.append(sizeEl);

    const stateCell = makeElement("span", "cell cell-state");
    const badge = makeElement("span", "badge");
    stateCell.append(badge);

    const actionCell = makeElement("span", "cell cell-action");
    const actions = makeElement("span", "row-actions");
    if (mode === "done") {
      const again = makeElement("button", "btn-plain row-again", "Download again");
      again.type = "button";
      again.disabled = isBusy();
      again.setAttribute("aria-label", `Download ${clip.title || "this clip"} again`);
      again.onclick = () => doneAction("download-again", clip);
      actions.append(again);
    }
    const retryLink = makeElement("button", "btn-plain row-again", "Ask again");
    retryLink.type = "button";
    retryLink.disabled = isBusy();
    retryLink.hidden = true;
    retryLink.setAttribute("aria-label", `Ask for ${clip.title || "this clip"}'s link again`);
    retryLink.onclick = () => askAgain(clip);
    actions.append(retryLink);

    const retryDownloadBtn = makeElement("button", "btn-plain row-again", "Try again");
    retryDownloadBtn.type = "button";
    retryDownloadBtn.disabled = isBusy();
    retryDownloadBtn.hidden = true;
    retryDownloadBtn.setAttribute("aria-label", `Try downloading ${clip.title || "this clip"} again`);
    retryDownloadBtn.onclick = () => retryDownload(clip);
    actions.append(retryDownloadBtn);

    const remove = makeIconButton("Remove", ["M18 6 6 18", "m6 6 12 12"]);
    remove.classList.add("btn-plain", "row-action");
    remove.disabled = isBusy();
    remove.setAttribute(
      "aria-label",
      mode === "done" ? `Remove ${clip.title || "this clip"} from the done list` : `Remove ${clip.title || "this clip"} from the queue`,
    );
    remove.onclick = () => {
      if (mode === "queue") {
        state.clips = state.clips.filter((other) => other !== clip);
        render();
        queueChanged("remove", clip);
        return;
      }
      doneAction("remove", clip);
    };
    actions.append(remove);
    actionCell.append(actions);

    const progress = makeElement("div", "row-progress");
    const progressFill = makeElement("span");
    progress.append(progressFill);
    progress.hidden = true;
    row.append(selectCell, thumbCell, textCell, sizeCell, stateCell, actionCell, progress);

    /** @type {RowEntry} */
    const entry = { row, mode, checkbox, sub, reason, sizeEl, badge, inlineBadge, inlineSize, progress, progressFill, remove, retryLink, retryDownload: retryDownloadBtn, title };
    rows.set(clip, entry);
    paintRow(clip, entry);
    return row;
  }

  /**
   * @param {Clip} clip
   * @param {HTMLDivElement} row
   * @returns {HTMLInputElement}
   */
  function makeCheck(clip, row) {
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.className = "check";
    checkbox.checked = clip.selected !== false;
    checkbox.disabled = isBusy();
    checkbox.setAttribute("aria-label", `Include ${clip.title || "this clip"}`);
    /** @param {boolean} value */
    const setSelected = (value) => {
      clip.selected = value;
      checkbox.checked = value;
      row.classList.toggle("selected", value);
      if (!value) markUntick();
      syncSelection();
      queueChanged("selection", [clip]);
    };
    checkbox.onchange = () => setSelected(checkbox.checked);
    return checkbox;
  }

  /** Repaints the parts of a row a poll can change, without rebuilding it. */
  /** @param {Clip} clip @param {RowEntry | undefined} [entry] */
  function paintRow(clip, entry = rows.get(clip)) {
    if (!entry) return;
    const state = clipState(clip);
    entry.row.dataset.state = state;
    entry.row.classList.toggle("failed", state === "failed");
    entry.row.classList.toggle("selected", entry.mode === "queue" && clip.selected !== false);

    const text = badgeText(clip, state);
    entry.badge.textContent = text;
    entry.badge.className = `badge badge-${state}`;
    entry.inlineBadge.textContent = text;
    entry.inlineBadge.className = `badge badge-${state}`;

    const size = clip.sizeBytes ? formatBytes(clip.sizeBytes) : "";
    const counting = !clip.sizeBytes && !clip.sizeProbed;
    const sizeText = size || (counting ? "calculating" : "");
    entry.sizeEl.textContent = sizeText;
    entry.sizeEl.classList.toggle("calculating", counting && !size);
    entry.inlineSize.textContent = sizeText;
    entry.inlineSize.classList.toggle("calculating", counting && !size);

    const sub = subLine(clip, entry.mode);
    entry.sub.textContent = sub;
    entry.sub.hidden = !sub;
    entry.sub.setAttribute("title", sub);

    const reason = state === "failed" ? failureSentence(clip.failedMessage) : "";
    entry.reason.textContent = reason;
    entry.reason.hidden = !reason;
    entry.reason.setAttribute("title", clip.failedMessage || reason);

    const task = state === "downloading" && clip.index !== undefined ? activeTasks.get(clip.index) : null;
    entry.progress.hidden = !task;
    if (task) {
      const percent = task.total > 0 ? Math.min(100, Math.round((task.bytes / task.total) * 100)) : 0;
      entry.progressFill.style.width = `${percent}%`;
    }

    if (entry.checkbox) entry.checkbox.disabled = isBusy();
    entry.remove.disabled = isBusy();
    const askable = entry.mode === "queue" && !clip.url && clip.linkFailed === true;
    const retryable = entry.mode === "queue" && clip.failed === true;
    entry.retryLink.hidden = !askable || retryable;
    entry.retryLink.disabled = isBusy();
    entry.retryDownload.hidden = !retryable;
    entry.retryDownload.disabled = isBusy();
    if (entry.row.isConnected) syncActionColumns();
  }

  /** Repaints every row the page is holding. Cheap: it's twelve rows, not the whole queue. */
  function repaintRows() {
    for (const [clip, entry] of rows) paintRow(clip, entry);
    syncActionColumns();
  }

  /**
   * Gives the action column the width the buttons it's actually holding need.
   *
   * The column is a fixed width rather than `auto` so Size and State sit under the header's labels
   * whatever a row happens to be showing. But a row carrying a word — "Ask again", "Try again",
   * "Download again" — genuinely needs the room, and the only flexible column is the title, so a
   * per-row width would slide that row's numbers left of the labels above them. Hence the class on
   * the head and the whole list at once, and hence this call after anything that shows or hides one.
   */
  /** @param {HTMLDivElement | null} head @param {HTMLDivElement | null} list */
  function syncActionColumn(head, list) {
    if (!head || !list) return;
    const wide = Boolean(list.querySelector(".row-again:not([hidden])"));
    head.classList.toggle("actions-wide", wide);
    list.classList.toggle("actions-wide", wide);
  }

  function syncActionColumns() {
    syncActionColumn(elements.listHead, elements.clipsList);
    syncActionColumn(elements.doneHead, elements.doneList);
  }

  return { rows, renderRow, paintRow, repaintRows, syncActionColumns };
}
