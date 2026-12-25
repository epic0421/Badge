// @ts-check

import { titleCase } from "@shared/filename.js";
import { matchesFilter, parseFilter } from "../lib/filter.js";
import { medalPageUrl } from "@shared/medal-links.js";
import { MAX_CARDS } from "@shared/queue-limit.js";
import { downloadLabel, summaryLine } from "@shared/boot-state.js";
import { formatBytes, formatDate } from "../lib/format.js";

/** @typedef {import("../app/state.js").Clip} Clip */

/**
 * What a clip is doing, as one word. `clipState` is the only thing that decides it, and the badge,
 * the chip counts, the filter and the bulk bar all read it from there.
 *
 * @typedef {"done" | "downloading" | "failed" | "queued" | "waiting"} ClipState
 */

/** What the user can do to a row in the done list. */
/** @typedef {"download-again" | "remove"} DoneAction */

/**
 * What the user did to the grid: a sweep of tick boxes carries every clip it touched, a removal
 * carries the one clip. `main.js` tells the two apart with `Array.isArray`, which is the only form
 * TypeScript narrows a shared parameter with.
 *
 * @typedef {"selection" | "remove"} QueueChangeKind
 * @typedef {(kind: QueueChangeKind, changed: Clip[] | Clip) => void} QueueChangeListener
 */

/**
 * One row the page is holding: the row itself plus the handful of parts a poll repaints, so a byte
 * counter doesn't have to find its way back to them by class name.
 *
 * @typedef {object} RowEntry
 * @property {HTMLDivElement} row
 * @property {"queue" | "done"} mode Which list the row belongs to; it decides the first and last cells.
 * @property {HTMLInputElement | null} checkbox Null for a done row, which has no tick box.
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

/**
 * What the running batch has in flight for one clip. `bytes` and `total` are absent from a `start`
 * event, so `setSaveState` fills them with 0 on the way in: a bar with no numbers is a bar at zero.
 *
 * @typedef {{ bytes: number, total: number }} ActiveTask
 */

/** Rows per page, in both lists. */
const PAGE_SIZE = 12;

/** The `sessionStorage` key holding whether the done section was left open. */
const DONE_OPEN_KEY = "medal.doneOpen";
/** The `sessionStorage` key holding whether the finished card was dismissed. */
const FINISHED_DISMISSED_KEY = "medal.finishedDismissed";

/** The state chips, in the order they're shown. */
const CHIPS = [
  { key: "all", label: "All" },
  { key: "queued", label: "Queued" },
  { key: "downloading", label: "Downloading" },
  { key: "failed", label: "Failed" },
  { key: "waiting", label: "Waiting for link" },
];

/**
 * Turns a server failure message into one plain sentence.
 *
 * The patterns match what the CDN or the fetch actually throws (see the `throw new Error` sites in
 * src/cdn/stream.js and src/jobs/download-jobs.js); anything unrecognised passes through untouched,
 * because the raw message is usually the thing worth reading.
 */
const FAILURE_COPY = [
  { test: /404|not found|expired|signature|no longer on/i, text: "Link expired. Retry later." },
  { test: /403|401|unauthor|forbidden|login|auth/i, text: "Needs a Medal login." },
  { test: /stall|timeout|timed out|network|socket|ECONN|fetch failed|aborted/i, text: "Network timeout. Retry." },
  { test: /no video link|couldn.t find a video/i, text: "Medal wouldn't give a video link. Retry later." },
  { test: /removed|deleted|private/i, text: "Clip removed by its owner. Retrying will not help." },
  { test: /output folder|EACCES|EPERM|ENOENT|mkdir/i, text: "The downloads folder couldn't be written to." },
  { test: /bytes for this clip|byte range|honouring Range|ignored the Range/i, text: "The download stopped part way through. Retry." },
];

/** @param {unknown} message */
export function failureSentence(message) {
  const text = String(message ?? "").trim();
  if (!text) return "";
  for (const { test, text: copy } of FAILURE_COPY) if (test.test(text)) return copy;
  return text;
}

/**
 * The page's controls, by the type the markup gives them.
 *
 * Every id below is in index.html, the only page that loads this file, and ./status-messages.test.js
 * checks the two against each other on every run — so the map is complete and no lookup is null.
 * `getElementById` can't see that, and answers with `HTMLElement | null` for all of them, which would
 * mean a null test on every paint and no `disabled`, `checked` or `value` at all. The icons are
 * `Element`: they're <svg>, which is not an `HTMLElement`, and only `toggleAttribute` is used on them.
 *
 * @typedef {{
 *   linksBox: HTMLTextAreaElement,
 *   addButton: HTMLButtonElement,
 *   addLabel: HTMLSpanElement,
 *   clearTextButton: HTMLButtonElement,
 *   errorBanner: HTMLDivElement,
 *   errorBannerText: HTMLParagraphElement,
 *   errorBannerDismiss: HTMLButtonElement,
 *   actionBar: HTMLDivElement,
 *   summaryText: HTMLParagraphElement,
 *   statusText: HTMLParagraphElement,
 *   downloadButton: HTMLButtonElement,
 *   downloadLabel: HTMLSpanElement,
 *   downloadIcon: Element,
 *   cancelIcon: Element,
 *   cancelFetchButton: HTMLButtonElement,
 *   clearQueueButton: HTMLButtonElement,
 *   progressBar: HTMLDivElement,
 *   progressCaption: HTMLParagraphElement,
 *   progressFill: HTMLDivElement,
 *   progressPercent: HTMLSpanElement,
 *   templateLine: HTMLParagraphElement,
 *   templateText: HTMLSpanElement,
 *   templateEditButton: HTMLButtonElement,
 *   filters: HTMLDivElement,
 *   filterInput: HTMLInputElement,
 *   filterClear: HTMLButtonElement,
 *   chips: HTMLDivElement,
 *   bulkBar: HTMLDivElement,
 *   bulkText: HTMLParagraphElement,
 *   bulkRetry: HTMLButtonElement,
 *   bulkRemove: HTMLButtonElement,
 *   finished: HTMLDivElement,
 *   finishedSummary: HTMLParagraphElement,
 *   finishedDir: HTMLParagraphElement,
 *   finishedRetry: HTMLButtonElement,
 *   finishedClose: HTMLButtonElement,
 *   listHead: HTMLDivElement,
 *   clipsList: HTMLDivElement,
 *   selectAll: HTMLInputElement,
 *   emptyState: HTMLDivElement,
 *   emptyTitle: HTMLHeadingElement,
 *   emptyHint: HTMLParagraphElement,
 *   emptyExamples: HTMLUListElement,
 *   pager: HTMLElement,
 *   pagerInfo: HTMLParagraphElement,
 *   pagerPrev: HTMLButtonElement,
 *   pagerNext: HTMLButtonElement,
 *   pagerPages: HTMLDivElement,
 *   doneToggle: HTMLButtonElement,
 *   doneHead: HTMLDivElement,
 *   doneBody: HTMLDivElement,
 *   doneCount: HTMLSpanElement,
 *   doneList: HTMLDivElement,
 *   doneHint: HTMLParagraphElement,
 *   doneEmpty: HTMLParagraphElement,
 *   clearDoneButton: HTMLButtonElement,
 *   donePager: HTMLElement,
 *   donePagerInfo: HTMLParagraphElement,
 *   donePagerPrev: HTMLButtonElement,
 *   donePagerNext: HTMLButtonElement,
 *   donePagerPages: HTMLDivElement,
 * }} Elements
 */

/**
 * Finds the page's controls and builds the renderer over them.
 *
 * `state` is the page's clip lists. It's handed in rather than imported so this file doesn't own a
 * private copy of the truth, and it's read as `state.clips` on every pass rather than captured once:
 * the page *replaces* that array when it adopts the server's lists or empties them.
 *
 * `storage` is `sessionStorage`: it remembers whether the "Done this session" section was left open,
 * so a reload puts it back the way the user had it. It's handed in rather than reached for directly so
 * the renderer stays testable without a real browser.
 *
 * @param {{ state: { clips: import("../app/state.js").Clip[], done: import("../app/state.js").Clip[] }, storage?: { getItem: (key: string) => string | null, setItem: (key: string, value: string) => void, removeItem: (key: string) => void } }} page
 */
export function createRenderer({ state, storage = globalThis.sessionStorage }) {
  const elements = /** @type {Elements} */ (/** @type {unknown} */ ({
    linksBox: document.getElementById("links"),
    addButton: document.getElementById("add-button"),
    addLabel: document.getElementById("add-label"),
    clearTextButton: document.getElementById("clear-text-button"),

    errorBanner: document.getElementById("error-banner"),
    errorBannerText: document.getElementById("error-banner-text"),
    errorBannerDismiss: document.getElementById("error-banner-dismiss"),

    actionBar: document.getElementById("action-bar"),
    summaryText: document.getElementById("summary"),
    statusText: document.getElementById("status"),
    downloadButton: document.getElementById("download-button"),
    downloadLabel: document.getElementById("download-label"),
    downloadIcon: document.getElementById("download-icon"),
    cancelIcon: document.getElementById("cancel-icon"),
    cancelFetchButton: document.getElementById("cancel-fetch-button"),
    clearQueueButton: document.getElementById("clear-queue-button"),
    progressBar: document.getElementById("progress"),
    progressCaption: document.getElementById("progress-caption"),
    progressFill: document.getElementById("progress-fill"),
    progressPercent: document.getElementById("progress-percent"),
    templateLine: document.getElementById("template-line"),
    templateText: document.getElementById("template-text"),
    templateEditButton: document.getElementById("template-edit-button"),

    filters: document.getElementById("filters"),
    filterInput: document.getElementById("filter"),
    filterClear: document.getElementById("filter-clear"),
    chips: document.getElementById("chips"),

    bulkBar: document.getElementById("bulk-bar"),
    bulkText: document.getElementById("bulk-text"),
    bulkRetry: document.getElementById("bulk-retry"),
    bulkRemove: document.getElementById("bulk-remove"),

    finished: document.getElementById("finished"),
    finishedSummary: document.getElementById("finished-summary"),
    finishedDir: document.getElementById("finished-dir"),
    finishedRetry: document.getElementById("finished-retry"),
    finishedClose: document.getElementById("finished-close"),

    listHead: document.getElementById("list-head"),
    clipsList: document.getElementById("clips"),
    selectAll: document.getElementById("select-all"),
    emptyState: document.getElementById("empty"),
    emptyTitle: document.getElementById("empty-title"),
    emptyHint: document.getElementById("empty-hint"),
    emptyExamples: document.getElementById("empty-examples"),
    pager: document.getElementById("pager"),
    pagerInfo: document.getElementById("pager-info"),
    pagerPrev: document.getElementById("pager-prev"),
    pagerNext: document.getElementById("pager-next"),
    pagerPages: document.getElementById("pager-pages"),

    doneToggle: document.getElementById("done-toggle"),
    doneHead: document.getElementById("done-head"),
    doneBody: document.getElementById("done-body"),
    doneCount: document.getElementById("done-count"),
    doneList: document.getElementById("done-list"),
    doneHint: document.getElementById("done-hint"),
    doneEmpty: document.getElementById("done-empty"),
    clearDoneButton: document.getElementById("clear-done-button"),
    donePager: document.getElementById("done-pager"),
    donePagerInfo: document.getElementById("done-pager-info"),
    donePagerPrev: document.getElementById("done-pager-prev"),
    donePagerNext: document.getElementById("done-pager-next"),
    donePagerPages: document.getElementById("done-pager-pages"),
  }));


  /** @param {string | null | undefined} message */
  function setStatus(message) {
    elements.statusText.textContent = message ?? "";
  }

  /**
   * What the line currently says.
   *
   * The line is shared — a job's progress, a one-off result, and a standing hint about the selection
   * all write it — so a writer that wants to *withdraw* its own sentence has to be able to tell whether
   * the line is still its own. Only the exact string counts: anything else is somebody else's message
   * and none of this writer's business.
   */
  const getStatus = () => elements.statusText.textContent ?? "";


  /** @type {Map<string, string>} */
  const problems = new Map();
  let dismissed = false;

  /**
   * @param {string} key
   * @param {string} message
   */
  function reportProblem(key, message) {
    if (problems.get(key) === message) return;
    problems.set(key, message);
    dismissed = false;
    paintProblems();
  }

  /** @param {string} key */
  function resolveProblem(key) {
    if (!problems.delete(key)) return;
    paintProblems();
  }

  function paintProblems() {
    const first = problems.values().next().value;
    if (!first || dismissed) {
      elements.errorBanner.hidden = true;
      elements.errorBannerText.textContent = "";
      return;
    }
    elements.errorBannerText.textContent = first;
    elements.errorBanner.hidden = false;
  }

  elements.errorBannerDismiss.onclick = () => {
    dismissed = true;
    paintProblems();
  };

  /**
   * Shows or hides the line saying the queue hit its ceiling.
   *
   * `dropped` is how many clips the server refused to keep; anything falsy resolves it. It lives in the
   * banner rather than the status line because "you lost clips" must not vanish because a size probe
   * finished. `updateSummary` resolves it on every pass once the grid is back under the cap.
   */
  /** @param {number} dropped */
  function setCapNotice(dropped) {
    if (!dropped) {
      resolveProblem("cap");
      return;
    }
    reportProblem(
      "cap",
      `Your queue is over ${MAX_CARDS.toLocaleString("en-US")} clips — the newest ${dropped.toLocaleString("en-US")} weren't saved. Remove some to make room.`,
    );
  }

  /**
   * Shows the progress bar, and says what it's measuring.
   *
   * `fraction` is 0..1 for a determinate bar, the string "indeterminate" for a bar that slides on its
   * own (a phase with no known total), or null to hide it.
   *
   * `caption` is the sentence the bar belongs to — "Reading @exampleuser… 312 clips so far", "Looking up
   * links 40 of 210". It has its own line because the status line above is a running commentary that a
   * finished size probe or a filter hint overwrites, which would leave a percentage with nothing to
   * explain it. Only whoever holds the bar writes it.
   */
  /**
   * @param {number | "indeterminate" | null} fraction
   * @param {string} [caption]
   */
  function setProgress(fraction, caption = "") {
    if (fraction === null) {
      elements.progressBar.hidden = true;
      elements.progressCaption.textContent = "";
      elements.progressFill.classList.remove("progress-fill--indeterminate");
      elements.progressFill.style.width = "0%";
      elements.progressFill.setAttribute("aria-valuenow", "0");
      elements.progressPercent.textContent = "";
      return;
    }

    elements.progressBar.hidden = false;
    elements.progressCaption.textContent = caption ?? "";
    if (fraction === "indeterminate") {
      elements.progressFill.classList.add("progress-fill--indeterminate");
      elements.progressFill.style.width = "";
      elements.progressFill.setAttribute("aria-valuenow", "0");
      elements.progressPercent.textContent = "";
      return;
    }
    const percent = Math.round(Math.min(Math.max(fraction, 0), 1) * 100);
    elements.progressFill.classList.remove("progress-fill--indeterminate");
    elements.progressFill.style.width = `${(Math.min(Math.max(fraction, 0), 1) * 100).toFixed(2)}%`;
    elements.progressFill.setAttribute("aria-valuenow", String(percent));
    elements.progressPercent.textContent = `${percent}%`;
  }


  /**
   * @template {keyof HTMLElementTagNameMap} T
   * @param {T} tag
   * @param {string | null} [className]
   * @param {string} [text]
   * @returns {HTMLElementTagNameMap[T]}
   */
  function makeElement(tag, className, text) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text !== undefined) element.textContent = text;
    return element;
  }

  /** An inline stroke icon. Icons are decoration, so they're hidden from assistive tech. */
  /** @param {string[]} pathData @param {number} [size] */
  function makeIcon(pathData, size = 16) {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("width", String(size));
    svg.setAttribute("height", String(size));
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", "2");
    svg.setAttribute("stroke-linecap", "round");
    svg.setAttribute("stroke-linejoin", "round");
    svg.setAttribute("aria-hidden", "true");
    for (const d of pathData) {
      const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
      path.setAttribute("d", d);
      svg.append(path);
    }
    return svg;
  }

  /**
   * A thumbnail url we're willing to put in an <img src>. `thumbnail` comes from Medal's API, so it's
   * untrusted: only an absolute http(s) url is used, anything else (a javascript: url, a data: url
   * that could carry script, or junk) gets no image at all.
   */
  /** @param {unknown} url */
  function thumbnailUrl(url) {
    if (typeof url !== "string" || !url) return "";
    try {
      const parsed = new URL(url);
      return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed.href : "";
    } catch {
      return "";
    }
  }


  /** Indices the running batch has in flight, as `index -> { bytes, total }`, filled by setSaveState. */
  /** @type {Map<number, ActiveTask>} */
  let activeTasks = new Map();

  /**
   * The downloading clips the last snapshot left on screen, as a sorted index key.
   *
   * The list leads with whatever's downloading, so the moment a clip starts or stops fetching the rows
   * have to be *reordered* — and only `render()` rebuilds the DOM in the new order; `repaintRows()`
   * updates each row where it already sits. This remembers the in-flight set so a snapshot that merely
   * moves a byte counter redraws in place, and only one that changes *which* clips are in flight pays
   * for a rebuild.
   */
  let downloadingKey = "";

  /** @param {Clip} clip @returns {ClipState} */
  function clipState(clip) {
    if (clip.failed === true) return "failed";
    if (typeof clip.index === "number" && activeTasks.has(clip.index)) return "downloading";
    if (clip.savedAs) return "done";
    if (!clip.url) return "waiting";
    return "queued";
  }

  /** The badge's text. Every state carries words, so colour is never the only signal. */
  /** @param {Clip} clip @param {ClipState} state */
  function badgeText(clip, state) {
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

  /** @type {Map<Clip, RowEntry>} */
  const rows = new Map();

  /** Called whenever the *user* changes the grid — a tick, a removal, select-all. */
  /** @type {QueueChangeListener} */
  let queueChanged = () => {};
  /** @param {QueueChangeListener} listener */
  function onQueueChange(listener) {
    queueChanged = listener;
  }

  /** Called when the user asks for one refused clip's link again. */
  /** @type {(clip: Clip) => void} */
  let askAgain = () => {};
  /** @param {(clip: Clip) => void} listener */
  function onLinkAskAgain(listener) {
    askAgain = listener;
  }

  /** Called when the user asks to download one failed clip again. */
  /** @type {(clip: Clip) => void} */
  let retryDownload = () => {};
  /** @param {(clip: Clip) => void} listener */
  function onRetryDownload(listener) {
    retryDownload = listener;
  }

  /** Called when the user acts on a saved clip: "download-again" or "remove". */
  /** @type {(action: DoneAction, clip: Clip) => void} */
  let doneAction = () => {};
  /** @param {(action: DoneAction, clip: Clip) => void} listener */
  function onDoneAction(listener) {
    doneAction = listener;
  }

  let busy = false;
  let saveMode = "save";
  let untickJustHappened = false;
  let selectionHint = "";
  let fetching = false;
  let fetchActive = false;

  let page = 0;
  let donePage = 0;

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
      again.disabled = busy;
      again.setAttribute("aria-label", `Download ${clip.title || "this clip"} again`);
      again.onclick = () => doneAction("download-again", clip);
      actions.append(again);
    }
    const retryLink = makeElement("button", "btn-plain row-again", "Ask again");
    retryLink.type = "button";
    retryLink.disabled = busy;
    retryLink.hidden = true;
    retryLink.setAttribute("aria-label", `Ask for ${clip.title || "this clip"}'s link again`);
    retryLink.onclick = () => askAgain(clip);
    actions.append(retryLink);

    const retryDownloadBtn = makeElement("button", "btn-plain row-again", "Try again");
    retryDownloadBtn.type = "button";
    retryDownloadBtn.disabled = busy;
    retryDownloadBtn.hidden = true;
    retryDownloadBtn.setAttribute("aria-label", `Try downloading ${clip.title || "this clip"} again`);
    retryDownloadBtn.onclick = () => retryDownload(clip);
    actions.append(retryDownloadBtn);

    const remove = makeIconButton("Remove", ["M18 6 6 18", "m6 6 12 12"]);
    remove.classList.add("btn-plain", "row-action");
    remove.disabled = busy;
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
    checkbox.disabled = busy;
    checkbox.setAttribute("aria-label", `Include ${clip.title || "this clip"}`);
    /** @param {boolean} value */
    const setSelected = (value) => {
      clip.selected = value;
      checkbox.checked = value;
      row.classList.toggle("selected", value);
      if (!value) untickJustHappened = true;
      syncSelection();
      queueChanged("selection", [clip]);
    };
    checkbox.onchange = () => setSelected(checkbox.checked);
    return checkbox;
  }

  /** @param {Clip} clip @returns {HTMLSpanElement} */
  function makeThumb(clip) {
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
   * @param {string} label
   * @param {string[]} pathData
   */
  function makeIconButton(label, pathData) {
    const button = document.createElement("button");
    button.type = "button";
    button.append(makeIcon(pathData, 16));
    button.setAttribute("aria-label", label);
    return button;
  }

  /**
   * The title, linking to its Medal page when we have a usable one. The text is always set through
   * `textContent`, so a title containing markup renders as the markup it is.
   */
  /** @param {Clip} clip @returns {HTMLSpanElement} */
  function makeTitle(clip) {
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
  function subLine(clip, mode) {
    if (mode === "done") return clip.savedAs || "";
    return [clip.game ? titleCase(clip.game) : "", clip.username || "", formatDate(clip.date)].filter(Boolean).join(" · ");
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

    if (entry.checkbox) entry.checkbox.disabled = busy;
    entry.remove.disabled = busy;
    const askable = entry.mode === "queue" && !clip.url && clip.linkFailed === true;
    const retryable = entry.mode === "queue" && clip.failed === true;
    entry.retryLink.hidden = !askable || retryable;
    entry.retryLink.disabled = busy;
    entry.retryDownload.hidden = !retryable;
    entry.retryDownload.disabled = busy;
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
   * per-row width would slide that row's numbers left of the labels above them. Hence the class on the
   * head and the whole list at once, and hence this call after anything that shows or hides one.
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


  /** The clips the list should show: the chip's state, and the search box's words. */
  /** @type {string[]} */
  let filterTerms = [];
  let chip = "all";

  let gridRefreshQueued = false;
  function queueGridRefresh() {
    if (chip === "all" || gridRefreshQueued) return;
    gridRefreshQueued = true;
    queueMicrotask(() => {
      gridRefreshQueued = false;
      render();
    });
  }

  /** @param {Clip} clip */
  function matchesChip(clip) {
    return chip === "all" || clipState(clip) === chip;
  }

  function visibleClips() {
    const shown = state.clips.filter((clip) => matchesChip(clip) && matchesFilter(clip, filterTerms));
    const fetching = shown.filter((clip) => clipState(clip) === "downloading");
    if (fetching.length === 0) return shown;
    return fetching.concat(shown.filter((clip) => clipState(clip) !== "downloading"));
  }

  /** @returns {Record<ClipState | "all", number>} */
  function stateCounts() {
    const counts = /** @type {Record<ClipState | "all", number>} */ ({ all: state.clips.length, queued: 0, downloading: 0, failed: 0, waiting: 0 });
    for (const clip of state.clips) counts[clipState(clip)] += 1;
    return counts;
  }

  /**
   * The dim summary under the heading: "540 clips · about 14.2 GB · 12 failed".
   *
   * Built by `summaryLine` in shared/boot-state.js — the same code the server runs to write this
   * sentence into the HTML before the first paint, so the two can't drift and disagree on the first
   * paint.
   */
  function updateSummary() {
    const total = state.clips.length + state.done.length;
    if (total < MAX_CARDS && saveMode !== "cancel") setCapNotice(0);

    const counts = stateCounts();
    elements.summaryText.textContent = summaryLine(state.clips, state.done.length);

    renderChips(counts);
  }

  /** @param {Record<ClipState | "all", number>} counts */
  function renderChips(counts) {
    if (elements.chips.childElementCount !== CHIPS.length) {
      elements.chips.replaceChildren(
        ...CHIPS.map(({ key, label }) => {
          const button = makeElement("button", `btn-plain chip chip-${key}`, label);
          button.type = "button";
          button.dataset.chip = key;
          const count = makeElement("span", "chip-count");
          button.append(count);
          button.onclick = () => {
            chip = key;
            page = 0;
            render();
          };
          return button;
        }),
      );
    }
    for (const element of elements.chips.children) {
      const button = /** @type {HTMLButtonElement} */ (element);
      const key = /** @type {ClipState | "all"} */ (button.dataset.chip);
      button.setAttribute("aria-pressed", String(chip === key));
      /** @type {HTMLSpanElement} */ (button.querySelector(".chip-count")).textContent = String(counts[key] ?? 0);
    }
  }

  /**
   * Says, on the buttons a running job has taken away, why they can't be pressed.
   *
   * A disabled control is a mystery when the screen never states the reason: "Clear queue" going grey
   * beside a live "Cancel fetch" reads as a broken button, not as a job that's still running.
   * The reason goes on `aria-description`, which a screen reader announces after the label — a disabled
   * button is skipped by tab, so it has to be spoken to be heard at all. Cleared whenever nothing is
   * running.
   */
  function explainBarLocks() {
    const fetchLocked = fetching || fetchActive;
    const why = fetchLocked ? "Stop the fetch first" : busy ? "Stop the download first" : "";
    for (const button of [elements.clearQueueButton, elements.selectAll, elements.clearDoneButton]) {
      if (why && button.disabled) {
        button.setAttribute("aria-description", why);
      } else {
        button.removeAttribute("aria-description");
      }
    }
  }

  /** Update bar locks without repainting the server-provided summary. */
  function syncBarLocks() {
    const total = state.clips.length;
    const chosen = state.clips.filter((clip) => clip.selected !== false).length;
    const fetchLocked = fetching || fetchActive;
    if (saveMode === "cancel") {
      elements.clearQueueButton.disabled = true;
      explainBarLocks();
      return;
    }
    elements.downloadButton.disabled = chosen === 0 || busy || fetchLocked;
    elements.clearQueueButton.disabled = busy || fetchLocked || total === 0;
    explainBarLocks();
  }

  /** Reflects selection in the header box and the Download button. */
  function syncSelection() {
    const total = state.clips.length;
    const chosen = state.clips.filter((clip) => clip.selected !== false);
    const visible = visibleClips();

    updateSummary();
    elements.selectAll.disabled = busy || total === 0;
    elements.selectAll.checked = total > 0 && chosen.length === total;
    elements.selectAll.indeterminate = chosen.length > 0 && chosen.length < total;
    elements.selectAll.setAttribute("aria-label", `Select all ${total.toLocaleString("en-US")} clips in the queue`);
    syncBarLocks();

    if (saveMode === "cancel") return;
    elements.downloadLabel.textContent = downloadLabel(state.clips);
    const visibleChosen = visible.filter((clip) => clip.selected !== false).length;
    const selectionMismatch = visibleChosen !== chosen.length || visible.some((clip) => clip.selected === false);
    let hint = "";
    if (chosen.length === 0 && total) {
      hint = "Tick at least one clip to download.";
    } else if (chosen.length && selectionMismatch) {
      const shown = visible.length.toLocaleString("en-US");
      hint =
        chosen.length === total
          ? `Download will take all ${total.toLocaleString("en-US")} clips in the queue, not just the ${shown} you can see.`
          : `Download will take the ${chosen.length.toLocaleString("en-US")} ticked clips in the queue — this view shows ${shown}.`;
    }
    const ours = elements.statusText.textContent === "" || elements.statusText.textContent === selectionHint;
    if (hint && (ours || untickJustHappened)) {
      setStatus(hint);
      selectionHint = hint;
    } else if (ours && selectionHint) {
      setStatus("");
      selectionHint = "";
    }
    untickJustHappened = false;
  }

  /** Shows the bar's main button as "Download N" or "Cancel download". */
  /** @param {"save" | "cancel"} mode */
  function setSaveButtonMode(mode) {
    saveMode = mode;
    const cancel = mode === "cancel";
    elements.downloadIcon.toggleAttribute("hidden", cancel);
    elements.cancelIcon.toggleAttribute("hidden", !cancel);
    elements.downloadButton.classList.toggle("primary", !cancel);
    elements.downloadButton.classList.toggle("danger", cancel);
    if (cancel) {
      elements.downloadButton.hidden = false;
      elements.downloadLabel.textContent = "Cancel download";
      elements.downloadButton.disabled = false;
      syncBarLocks();
      return;
    }
    syncDownloadVisibility();
    syncSelection();
  }

  /**
   * Whether the bar's Download button is in the bar: out for the whole time a fetch is running, back
   * the moment it isn't — unless the button is currently the batch's Cancel, which is the only way to
   * stop a batch and so always stays.
   *
   * Keyed on `fetchActive` (a fetch is running, any phase) rather than `fetching` (clips are still
   * arriving) so the button doesn't reappear beside "Cancel fetch" during the sizing tail. `fetching` is
   * the narrower lock the add side uses; the bar wants the wider one.
   */
  function syncDownloadVisibility() {
    if (saveMode === "cancel") return;
    elements.downloadButton.hidden = fetching || fetchActive;
  }

  /**
   * The bar's second button: "Cancel fetch", shown while the server has a fetch this page can stop.
   *
   * It lives in the bar rather than beside the links box because the bar is where the count the fetch is
   * changing is shown, and that's the number a decision to stop is made against.
   */
  /** @param {"cancel" | "idle"} mode */
  function setFetchButtonMode(mode) {
    const next = mode === "cancel";
    const changed = fetchActive !== next;
    fetchActive = mode === "cancel";
    elements.cancelFetchButton.hidden = !fetchActive;
    syncDownloadVisibility();
    if (changed) syncBarLocks();
  }

  /**
   * Records what the running batch has in flight, and repaints the rows and the status line from it.
   *
   * The snapshot is the whole state, so this never accumulates: any one call is enough to draw the
   * bar and every row on its own.
   *
   * `bytesDone`/`bytesTotal` are the batch's running byte counts. They're optional because the
   * server's snapshot only reports bytes *per clip in flight* — a page can add up what's arrived, but
   * it can't know the size of a clip the CDN hasn't answered for yet. So the byte clause is printed
   * only when both numbers are there.
   */
  /**
   * @param {{ total?: number, done?: number, failed?: number, active?: { index: number, bytes?: number | null, total?: number | null }[], bytesDone?: number, bytesTotal?: number }} [snapshot]
   */
  function setSaveState({ total = 0, done = 0, failed = 0, active = [], bytesDone = 0, bytesTotal = 0 } = {}) {
    activeTasks = new Map(active.map((task) => [task.index, { bytes: task.bytes ?? 0, total: task.total ?? 0 }]));
    const key = [...activeTasks.keys()].sort((a, b) => a - b).join(",");
    if (key !== downloadingKey) {
      downloadingKey = key;
      render();
    } else {
      repaintRows();
      renderChips(stateCounts());
    }

    if (!total) return;
    const parts = [`Downloading ${done + failed} of ${total}`];
    if (bytesTotal > 0) parts.push(`${formatBytes(bytesDone)} of ${formatBytes(bytesTotal)}`);
    parts.push("running on the server, safe to close this tab");
    setStatus(parts.join(" · "));
  }

  /**
   * Says whether clips are still arriving from a fetch, which is a different lock from `setBusy`.
   *
   * A save freezes the rows because it's writing into clips the user is looking at. A running fetch
   * owns the bar, including the sizing tail; the links box is frozen only while clips are arriving.
   *
   * The Download button is taken out of the bar outright rather than left there greyed: a disabled
   * button still occupies its slot and still reads as the bar's primary action, so a fetch left a dead
   * button next to a live "Cancel". Hiding it leaves the bar's one live control unopposed.
   *
   * It does not follow that a save and a fetch can't overlap — they can, because nothing in the save
   * flow refuses to start while `fetching` is set (its only read of the flag is the idle watch standing
   * down), and a row's "Try again" is gated on `busy` alone. So a batch really can start under a live
   * fetch. What keeps this from racing the "Cancel download" state is `syncDownloadVisibility`'s own
   * first line: while the button is the batch's Cancel, a fetch doesn't get to hide it.
   */
  /** @param {boolean} value */
  function setFetching(value) {
    if (fetching === value) return;
    fetching = value;
    syncDownloadVisibility();
    syncSelection();
  }

  /**
   * Locks every row's controls while a bulk save runs.
   *
   * Guarded like the two flags beside it, and for a reason that only shows up at load. The store's one
   * subscriber is called immediately when it registers, so this runs once with `saving: false` before
   * the page has read anything — and the store hands the whole snapshot on *every* flag change. An
   * unchanged lock repaints nothing that could have gone stale, but it does rewrite the Download label
   * and the summary line from a queue this page hasn't loaded yet, erasing for a frame and a half the
   * numbers the server had already painted into the HTML (see src/http/boot-state.js).
   */
  /** @param {boolean} value */
  function setBusy(value) {
    if (busy === value) return;
    busy = value;
    repaintRows();
    syncSelection();
    doneDirty = true;
    renderDone();
    renderBulkBar();
    renderFinished();
  }

  /**
   * Records a clip's video url ("" when Medal won't give one) and repaints its row.
   *
   * The refusal is stamped with the time here as well as in the stored grid, because the page's clip
   * objects are what decide whether the *next* fetch is asked to chase this one (shared/link-retry.js).
   */
  /**
   * @param {Clip} clip
   * @param {string} url
   * @param {string} [at]
   */
  function setClipUrl(clip, url, at) {
    clip.url = url;
    clip.linkFailed = !url;
    clip.linkFailedAt = url ? "" : (at || new Date().toISOString());
    if (url) delete clip.needsUrl;
    paintRow(clip);
    renderChips(stateCounts());
    queueGridRefresh();
  }

  /**
   * Record a clip's file size (0 if unknown) and whether that answer is final.
   *
   * `settled` is false when the CDN never stated a size — a dropped connection, or a 403/404 off an
   * expired signed link — and the clip stays "calculating" so a later pass is asked again. Passing
   * true (the default) closes the clip out for good, which is right for the answers that *are* final:
   * a stated size, a stated zero, or a clip we've given up on linking. Without the split, a failed
   * probe would settle the clip at 0 and the queue's total would stay short with nothing to retry.
   */
  /**
   * @param {Clip} clip
   * @param {number} bytes
   * @param {boolean} [settled]
   */
  function setClipSize(clip, bytes, settled = true) {
    clip.sizeBytes = bytes;
    clip.sizeProbed = settled !== false;
    paintRow(clip);
    updateSummary();
  }

  /** Select or deselect every clip in the queue — not merely the ones on this page or in this view. */
  /** @param {boolean} selected */
  function setAllSelected(selected) {
    const changed = state.clips.filter((clip) => (clip.selected !== false) !== selected);
    for (const clip of changed) clip.selected = selected;
    if (!selected && state.clips.length) untickJustHappened = true;
    for (const [clip, entry] of rows) {
      if (entry.checkbox) entry.checkbox.checked = clip.selected !== false;
      entry.row.classList.toggle("selected", clip.selected !== false);
    }
    syncSelection();
    if (changed.length) queueChanged("selection", changed);
  }


  function onFilterChanged() {
    filterTerms = parseFilter(elements.filterInput.value);
    elements.filterClear.hidden = elements.filterInput.value === "";
    page = 0;
    render();
  }

  elements.filterInput.addEventListener("input", onFilterChanged);
  elements.filterClear.onclick = () => {
    elements.filterInput.value = "";
    onFilterChanged();
    elements.filterInput.focus();
  };

  /** Drops the filter and the chip. Called when the queue is cleared. */
  function resetFilter() {
    let changed = false;
    if (filterTerms.length || elements.filterInput.value !== "") {
      elements.filterInput.value = "";
      filterTerms = [];
      elements.filterClear.hidden = true;
      changed = true;
    }
    if (chip !== "all") {
      chip = "all";
      changed = true;
    }
    return changed;
  }


  const failedClips = () => state.clips.filter((clip) => clip.failed === true);

  /**
   * The bar over the rows while the Failed chip is active.
   *
   * The page can't tell a failure that would succeed on a retry from one that never will — the
   * server's `failedMessage` is free text — so the sentence says only what it knows.
   */
  function renderBulkBar() {
    const failed = failedClips();
    const show = chip === "failed" && failed.length > 0;
    elements.bulkBar.hidden = !show;
    if (!show) return;
    elements.bulkText.textContent = `${failed.length} clip${failed.length === 1 ? "" : "s"} failed.`;
    elements.bulkRetry.textContent = `Retry ${failed.length} failed`;
    elements.bulkRetry.disabled = busy;
    elements.bulkRemove.disabled = busy;
  }

  /**
   * Whether the closing card owns the empty space below the toolbar.
   *
   * Extracted because the empty-queue panel has to ask the same question: "Done this session" outlives
   * the queue, and the card and the paste-a-profile panel must not stack up both explaining that
   * nothing is queued. The card is the more specific of the two, so it wins.
   */
  function finishedIsVisible() {
    const chosen = state.clips.filter((clip) => clip.selected !== false);
    return state.done.length > 0 && chosen.length === 0;
  }

  let finishedDismissed = readFinishedDismissed();
  function readFinishedDismissed() {
    try {
      return storage.getItem(FINISHED_DISMISSED_KEY) === "1";
    } catch {
      return false;
    }
  }
  /** @param {boolean} value */
  function writeFinishedDismissed(value) {
    try {
      if (value) storage.setItem(FINISHED_DISMISSED_KEY, "1");
      else storage.removeItem(FINISHED_DISMISSED_KEY);
    } catch {
    }
  }

  function dismissFinished() {
    finishedDismissed = true;
    writeFinishedDismissed(true);
    renderFinished();
  }

  /**
   * The card that closes out a session: everything saved, nothing left to do.
   *
   * "Nothing left to do" means nothing *ticked*, not an empty queue — a queue of clips the user has
   * unticked, or of failures they haven't taken back, is a queue a Download press wouldn't act on, and
   * that's the moment the card is worth showing. It's the same surface as every other panel rather than
   * a green success card, because this is a state, not a celebration.
   *
   * Only the numbers the page actually has are printed: a queue whose sizes are still being probed has
   * no total, and a card that guessed at one would be corrected a second later.
   */
  function renderFinished() {
    const failed = failedClips();
    const show = finishedIsVisible();
    if (!show) {
      if (finishedDismissed) {
        finishedDismissed = false;
        writeFinishedDismissed(false);
      }
    }
    elements.finished.hidden = !show || finishedDismissed;
    if (elements.finished.hidden) return;

    const saved = state.done.length;
    const size = state.done.reduce((sum, clip) => sum + (clip.sizeBytes || 0), 0);
    const parts = [`${saved.toLocaleString("en-US")} clip${saved === 1 ? "" : "s"} saved`];
    if (failed.length) parts.push(`${failed.length} failed`);
    if (size) parts.push(`${formatBytes(size)} in total`);
    elements.finishedSummary.textContent = parts.join(" · ");
    elements.finishedDir.textContent = "They're in this server's downloads folder, in a folder stamped with the time the batch ran.";
    elements.finishedRetry.hidden = failed.length === 0;
    if (failed.length) {
      elements.finishedRetry.textContent = `Retry ${failed.length} failed`;
      elements.finishedRetry.disabled = busy;
    }
  }


  /**
   * Which page numbers to show, with `null` standing for an ellipsis.
   *
   * Always the first, the last, and the current page's two neighbours; the rest is folded. A thousand-
   * clip queue is 84 pages, and a control that listed them all is a wall of numbers you scan rather
   * than read — but "Page 7 of 84" with only Prev and Next means 7 presses to get anywhere.
   */
  /**
   * @param {number} current
   * @param {number} pageCount
   * @returns {(number | null)[]}
   */
  function pageSlots(current, pageCount) {
    const wanted = new Set([0, pageCount - 1, current - 2, current - 1, current, current + 1, current + 2]);
    /** @type {(number | null)[]} */
    const slots = [];
    let previous = -2;
    for (let index = 0; index < pageCount; index += 1) {
      if (!wanted.has(index)) continue;
      if (slots.length && index - previous > 1) slots.push(null);
      slots.push(index);
      previous = index;
    }
    return slots;
  }

  /**
   * @param {HTMLElement} nav
   * @param {HTMLParagraphElement} info
   * @param {HTMLButtonElement} prev
   * @param {HTMLButtonElement} next
   * @param {HTMLDivElement} pages
   * @param {number} shown
   * @param {number} total
   * @param {number} current
   */
  function renderPager(nav, info, prev, next, pages, shown, total, current) {
    const show = total > PAGE_SIZE;
    nav.hidden = !show;
    if (!show) return;
    const from = current * PAGE_SIZE;
    const pageCount = Math.ceil(total / PAGE_SIZE);
    info.textContent = `Page ${current + 1} of ${pageCount.toLocaleString("en-US")} · showing ${from + 1}\u2013${from + shown} of ${total.toLocaleString("en-US")}`;
    prev.disabled = current === 0;
    next.disabled = current >= pageCount - 1;

    pages.replaceChildren(
      ...pageSlots(current, pageCount).map((index) => {
        if (index === null) {
          const gap = makeElement("span", "pager-gap");
          gap.textContent = "\u2026";
          gap.setAttribute("aria-hidden", "true");
          return gap;
        }
        const button = makeElement("button", "btn-plain pager-page");
        button.type = "button";
        button.textContent = String(index + 1);
        button.setAttribute("aria-label", `Go to page ${index + 1}`);
        if (index === current) button.setAttribute("aria-current", "page");
        else button.onclick = () => onPageChosen(pages, index);
        return button;
      }),
    );
  }

  /**
   * Which pager a page button belongs to, and the move it asks for.
   *
   * Both pagers are drawn by the same function, and the only thing that differs is which counter the
   * click has to move — so the button is matched back to its pager by identity rather than by an id
   * string that would have to be kept in step with the markup.
   */
  /**
   * @param {HTMLDivElement} pages
   * @param {number} index
   */
  function onPageChosen(pages, index) {
    if (pages === elements.pagerPages) applyPage(index);
    else applyDonePage(index);
  }



  let doneOpen = readDoneOpen();
  function readDoneOpen() {
    try {
      return storage.getItem(DONE_OPEN_KEY) === "1";
    } catch {
      return false;
    }
  }

  /** Puts `doneOpen` on the controls. `renderDone` fills the rows; this only moves the fold. */
  function paintDoneOpen() {
    document.documentElement.classList.toggle("done-open", doneOpen);
    elements.doneToggle.setAttribute("aria-expanded", String(doneOpen));
    elements.doneBody.hidden = !doneOpen;
  }
  paintDoneOpen();

  /** True when the rows no longer match `state.done`. Cheap to set, so every change sets it. */
  let doneDirty = true;
  /**
   * How many saved clips the rows were last built from.
   *
   * The dirty flag catches a clip whose *contents* changed; this catches one whose *membership* did.
   * A clip moving from the queue to the record mid-batch is done by the save flow, which has no way to
   * reach the flag — so membership has to be checked by counting.
   */
  let doneDrawn = -1;
  let doneSource = state.done;

  function renderDone() {
    const total = state.done.length;
    if (doneSource !== state.done) {
      doneSource = state.done;
      doneDirty = true;
    }
    if (doneDrawn !== total) doneDirty = true;
    const size = state.done.reduce((sum, clip) => sum + (clip.sizeBytes || 0), 0);
    elements.doneCount.textContent = total
      ? `(${total.toLocaleString("en-US")}${size ? ` · ${formatBytes(size)}` : ""})`
      : "";
    elements.clearDoneButton.hidden = !doneOpen || total === 0;
    elements.clearDoneButton.disabled = busy;
    explainBarLocks();

    elements.doneEmpty.hidden = total !== 0;
    elements.doneHint.hidden = total === 0;
    elements.doneHead.hidden = total === 0;
    elements.doneList.hidden = total === 0;
    if (total === 0) {
      rows.forEach((entry, clip) => {
        if (entry.mode === "done") rows.delete(clip);
      });
      renderPager(elements.donePager, elements.donePagerInfo, elements.donePagerPrev, elements.donePagerNext, elements.donePagerPages, 0, 0, 0);
      doneDirty = true;
      doneDrawn = 0;
      return;
    }
    if (!doneOpen) {
      doneDirty = true;
      return;
    }
    if (!doneDirty) {
      for (const [clip, entry] of rows) if (entry.mode === "done") paintRow(clip, entry);
      return;
    }
    doneDirty = false;
    doneDrawn = total;

    const ordered = [...state.done].reverse();
    const pageCount = Math.max(1, Math.ceil(ordered.length / PAGE_SIZE));
    if (donePage > pageCount - 1) donePage = pageCount - 1;
    if (donePage < 0) donePage = 0;
    const start = donePage * PAGE_SIZE;
    const pageClips = ordered.slice(start, start + PAGE_SIZE);

    rows.forEach((entry, clip) => {
      if (entry.mode === "done") rows.delete(clip);
    });
    elements.doneList.replaceChildren(...pageClips.map((clip) => renderRow(clip, "done")));
    syncActionColumns();
    renderPager(elements.donePager, elements.donePagerInfo, elements.donePagerPrev, elements.donePagerNext, elements.donePagerPages, pageClips.length, ordered.length, donePage);
  }

  /** @param {boolean} open */
  function setDoneOpen(open) {
    doneOpen = open;
    try {
      storage.setItem(DONE_OPEN_KEY, open ? "1" : "0");
    } catch {}
    paintDoneOpen();
    renderDone();
  }

  elements.doneToggle.onclick = () => setDoneOpen(!doneOpen);

  /** Called when the button is pressed. The page does the actual clearing. */
  /** @type {() => void | Promise<void>} */
  let clearDoneAsked = () => {};
  /** @param {() => void | Promise<void>} listener */
  function onClearDone(listener) {
    clearDoneAsked = listener;
  }
  elements.clearDoneButton.onclick = () => {
    elements.clearDoneButton.disabled = true;
    void clearDoneAsked();
  };

  /**
   * Puts the button back, and puts focus in `focus` if one is given.
   *
   * The focus argument exists because the two outcomes want different places: a refused clear leaves
   * the record on screen and focus stays on the button, but a successful one empties it, and the button
   * goes away with an empty record — focus can't sit on a hidden control, so the page passes the links
   * box instead.
   */
  /** @param {HTMLElement | null} [focus] */
  function clearDoneSettled(focus) {
    elements.clearDoneButton.disabled = busy;
    if (focus) focus.focus();
    else if (!elements.clearDoneButton.hidden) elements.clearDoneButton.focus();
  }

  /**
   * Moves the done list to page `n`, within its own bounds.
   *
   * The list is only repainted when its rows are stale, so a page change has to say so itself.
   */
  /** @param {number} n */
  function applyDonePage(n) {
    const pageCount = Math.max(1, Math.ceil(state.done.length / PAGE_SIZE));
    donePage = Math.min(Math.max(n, 0), pageCount - 1);
    doneDirty = true;
    renderDone();
  }

  elements.donePagerPrev.onclick = () => applyDonePage(donePage - 1);
  elements.donePagerNext.onclick = () => applyDonePage(donePage + 1);


  /** Redraw the current page of the queue from state. */
  function render() {
    rows.forEach((entry, clip) => {
      if (entry.mode === "queue") rows.delete(clip);
    });

    const total = state.clips.length;
    const visible = visibleClips();
    const pageCount = Math.max(1, Math.ceil(visible.length / PAGE_SIZE));
    if (page > pageCount - 1) page = pageCount - 1;
    if (page < 0) page = 0;

    const start = page * PAGE_SIZE;
    const pageClips = visible.slice(start, start + PAGE_SIZE);
    elements.clipsList.replaceChildren(...pageClips.map((clip) => renderRow(clip, "queue")));
    syncActionColumns();

    const hasRows = visible.length > 0;
    elements.listHead.hidden = !hasRows;
    elements.clipsList.hidden = !hasRows;
    elements.filters.hidden = total === 0;
    renderEmptyState(visible.length, total);
    renderBulkBar();
    renderFinished();
    renderPager(elements.pager, elements.pagerInfo, elements.pagerPrev, elements.pagerNext, elements.pagerPages, pageClips.length, visible.length, page);
    syncSelection();
    renderDone();
  }

  /**
   * The empty state says different things depending on why nothing is showing: an empty queue needs
   * links, a filtered one just needs the filter cleared.
   */
  /** @param {number} visibleCount @param {number} total */
  function renderEmptyState(visibleCount, total) {
    const filtered = total > 0 && visibleCount === 0;
    elements.emptyState.hidden = filtered ? false : total > 0 || finishedIsVisible();
    if (filtered) {
      elements.emptyTitle.textContent = "No clips match";
      elements.emptyHint.replaceChildren();
      elements.emptyHint.append("Clear the filter to see all ", String(total), " clip", total === 1 ? "" : "s", ".");
      elements.emptyExamples.hidden = true;
      elements.emptyState.classList.add("filtered");
      return;
    }
    elements.emptyExamples.hidden = false;
    elements.emptyState.classList.remove("filtered");
    elements.emptyTitle.textContent = "Your queue is empty";
    elements.emptyHint.textContent = "Paste a profile to add all of its clips, or paste clip links one per line. Downloads run on this machine, so you can close the tab once they start.";
  }

  /**
   * Brings the queue to the top of the screen.
   *
   * `smooth` is dropped for anyone who's asked the OS to cut animation, and the scroll is skipped
   * entirely when the page is already showing the queue.
   */
  function revealGrid() {
    if (elements.clipsList.hidden) return;
    const box = elements.actionBar.getBoundingClientRect();
    if (box.top >= 0 && box.top <= Math.min(80, innerHeight * 0.2)) return;
    const smooth = !matchMedia("(prefers-reduced-motion: reduce)").matches;
    elements.actionBar.scrollIntoView({ behavior: smooth ? "smooth" : "auto", block: "start" });
  }

  /** @param {number} n */
  function applyPage(n) {
    const pageCount = Math.max(1, Math.ceil(visibleClips().length / PAGE_SIZE));
    page = Math.min(Math.max(n, 0), pageCount - 1);
    render();
  }

  /** Jump back to the first page (used after a fetch, so the newest clips are visible). */
  function resetPage() {
    page = 0;
  }

  elements.pagerPrev.onclick = () => applyPage(page - 1);
  elements.pagerNext.onclick = () => applyPage(page + 1);
  elements.finishedClose.onclick = dismissFinished;

  /** The line under the bar saying what files are called, and how to change it. */
  /** @param {string} text */
  function setFilenameTemplate(text) {
    elements.templateText.textContent = text ? `Files are named like ${text}.mp4` : "";
    elements.templateLine.hidden = !text;
  }

  return {
    elements,
    render,
    setStatus,
    getStatus,
    setCapNotice,
    reportProblem,
    resolveProblem,
    setProgress,
    setSaveState,
    setSaveButtonMode,
    setFetchButtonMode,
    setFilenameTemplate,
    setClipUrl,
    setClipSize,
    setBusy,
    setFetching,
    setAllSelected,
    resetFilter,
    resetPage,
    revealGrid,
    onQueueChange,
    onLinkAskAgain,
    onRetryDownload,
    onDoneAction,
    onClearDone,
    clearDoneSettled,
    renderDone,
    setDoneOpen,
    failureSentence,
    PAGE_SIZE,
  };
}
