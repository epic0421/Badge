// @ts-check
// Everything that touches the page: the rows, the action bar, the chips, the two pagers, the
// empty/finished states and the one status line.
//
// This is a factory, not a module of singletons: the element handles, the row map, the two page
// counters and the filter are per-instance state, which is what makes the file testable and keeps it
// from leaking into every importer.
//
// The queue and the done list are drawn by the *same* row builder (`renderRow(clip, mode)`); they
// differ only in what the row's first and last cells hold. Two copies of the row markup is how a
// layout change ends up applied to one list and not the other.
//
// Rows are updated in place wherever a poll only changes a number; the list is rebuilt only when
// membership, order, the filter or the page change — otherwise a 500-clip queue would rebuild 12 rows
// (and lose the checkbox you're aiming at) every second and a half.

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
  // Signed-link cases first: Badge has no login, so an expired signature is a link that needs
  // refreshing, not an auth problem. Matching the expiry words before the auth rule is what keeps them
  // apart; a bare 401/403 with no expiry wording still falls through to the auth rule below.
  { test: /404|not found|expired|signature|no longer on/i, text: "Link expired. Retry later." },
  { test: /403|401|unauthor|forbidden|login|auth/i, text: "Needs a Medal login." },
  { test: /stall|timeout|timed out|network|socket|ECONN|fetch failed|aborted/i, text: "Network timeout. Retry." },
  { test: /no video link|couldn.t find a video/i, text: "Medal wouldn't give a video link. Retry later." },
  { test: /removed|deleted|private/i, text: "Clip removed by its owner. Retrying will not help." },
  { test: /output folder|EACCES|EPERM|ENOENT|mkdir/i, text: "The downloads folder couldn't be written to." },
  // A ranged fetch that came back short or wrong, however the writer or the range validator words it:
  // it didn't finish, and asking again usually works.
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

  // ---- the one status line ----
  //
  // Everything the page wants to say *now*: what a job is doing, why a button is disabled, what a
  // paste just did. It's the only live region outside the drawer, so a screen reader hears one sentence
  // per change rather than a chorus.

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

  // ---- the error banner ----
  //
  // The status line is a running commentary, so it's the wrong home for anything that has to outlive the
  // next sentence. Problems are keyed, so two independent ones (a write that didn't land, a queue over
  // the ceiling) can't clear each other — the banner shows the first one still open and disappears when
  // the last one closes.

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

  // ---- small DOM helpers ----
  //
  // `makeElement` is the only way anything user-supplied reaches the page: `textContent`, never
  // `innerHTML`. A clip title is Medal's text, and a filename is built from it.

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

  // ---- what a clip's state is ----
  //
  // One function answers it, because the badge, the chip counts, the filter and the bulk bar all have
  // to agree, and a second opinion on "is this clip downloading" is how they drift.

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

  // ---- the rows ----
  //
  // One entry per clip the page is drawing: the row itself and the handful of parts a poll repaints.
  // Keyed by the clip object, which is the identity the flows hold on to across a re-read.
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

  let busy = false; // a bulk save is running: individual controls are locked
  let saveMode = "save"; // "save" | "cancel": what the bar's main button currently does
  // True when the last thing the user did to the ticks was leave nothing ticked. The tick hint is
  // derived on every pass (see `syncSelection`), so this flag's only job is to let a fresh untick write
  // the hint even when the status line is holding a passive message that isn't ours to replace.
  let untickJustHappened = false;
  // The exact sentence `syncSelection` last wrote to the status line, or "" when the line isn't its
  // to touch. The line is shared with job progress and one-off results, so `syncSelection` may only
  // replace or clear a hint it wrote itself. Tracking the string (rather than a boolean) is what lets a
  // hint refresh when the selection changes without clobbering a fresher message.
  let selectionHint = "";
  // True while clips are still arriving from a fetch. Unlike `busy` it locks nothing in the rows —
  // the cards arriving are the point of the job, and hiding their controls would be silly — but a
  // Download press during one would start a batch over a queue that's still being written.
  let fetching = false;
  // True while the server has a fetch this page is following, across every phase of it — reading,
  // looking links up, and measuring sizes. `fetching` goes false once the cards have landed and only
  // sizes are left, because by then a fresh paste is safe; the bar's Download button, though, must stay
  // out for the whole fetch and not reappear beside "Cancel fetch".
  let fetchActive = false;

  // Pagination. Each list has its own page, because turning a page in the record must not move the
  // queue the user is working on.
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
    // The phone's second line: the badge and the size, which have no columns of their own down there.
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
    // A clip Medal refused a link for is left alone for a day, so this is the only way to say "ask
    // now". It's painted only for a queue row that's still linkless — see `paintRow`.
    const retryLink = makeElement("button", "btn-plain row-again", "Ask again");
    retryLink.type = "button";
    retryLink.disabled = busy;
    retryLink.hidden = true;
    retryLink.setAttribute("aria-label", `Ask for ${clip.title || "this clip"}'s link again`);
    retryLink.onclick = () => askAgain(clip);
    actions.append(retryLink);

    // A lone failure in an "All" view has no way to be retried on its own ("Retry N failed" only
    // appears under the Failed chip), so this is the row's copy of that button. Painted only for a
    // queue row whose last batch failed — see `paintRow`.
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
        // Named rather than "structure" so the page knows this one is the server's to undo too.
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
      // The hint belongs to this act and to nothing else, so it's armed here and spent in
      // `syncSelection`.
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
      // An <img> with no usable src keeps its 16:9 box and shows only the CSS background, so an
      // unusable thumbnail degrades to a plain dark tile rather than a broken-image icon.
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
    // The phone row has no Size column, so its inline copy needs the same text and the same italic
    // "calculating" placeholder as the Size column.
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
    // "Ask again" only means something for a queue row Medal refused a link for — a clip that has a
    // url has nothing to ask about, and a done row isn't in the queue to be filled.
    const askable = entry.mode === "queue" && !clip.url && clip.linkFailed === true;
    // "Try again" is for a queue row whose last batch couldn't write it. A clip can't be both (a clip
    // with no link was never downloadable), but the two share the fixed action column, so a failure
    // wins and the ask is left out.
    const retryable = entry.mode === "queue" && clip.failed === true;
    entry.retryLink.hidden = !askable || retryable;
    entry.retryLink.disabled = busy;
    entry.retryDownload.hidden = !retryable;
    entry.retryDownload.disabled = busy;
    // A repaint can be the thing that shows or hides a word button, and the column's width is a
    // property of the whole list. `isConnected` skips the pass `renderRow` makes before the row has
    // been appended — both lists' builders size the column once their new rows are all in place.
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

  // ---- the summary, the chips and the bar ----

  /** The clips the list should show: the chip's state, and the search box's words. */
  /** @type {string[]} */
  let filterTerms = [];
  let chip = "all";

  // A state chip is selected, so a clip whose state changes moves in or out of the list the user is
  // looking at — but while a fetch is resolving links or measuring sizes, `setClipUrl`/`setClipSize`
  // repaint the row and the chip counts and leave the rows and the pager line alone, so "Waiting for
  // link" keeps showing clips that have since resolved. This coalesces a burst of state changes into
  // one re-paginating render on the next microtask.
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
    // A clip the batch is fetching right now leads the list: the byte count a user is watching is the
    // thing they went looking for, and in a long queue it sat on whatever page its position fell on.
    // Everything else keeps the order the queue already had — two stable filters, not a sort, so a
    // re-render never shuffles the clips that aren't moving.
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
    // Back under the ceiling, so the warning has nothing left to warn about — but not while a batch
    // owns the grid. A batch replaces `state.clips` with its own work list (see `restoreQueue` in
    // ../app/save-flow.js), which is whatever the user ticked rather than the queue, so this total
    // says nothing about the queue's ceiling; and a batch runs size probes, each of which lands here,
    // so the first one would erase a warning about clips the user never got. That is the exact thing
    // the banner exists to prevent. `leaveSavingState` drops the saving flag before it hands the
    // button back, so this still reads "batch" on the repaint that comes out of one; the queue is
    // re-adopted after that, and the check resumes against a real queue length.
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
   * beside a live "Cancel fetch" reads as a broken button, not as a queue that's still being written.
   * The reason goes on `aria-description`, which a screen reader announces after the label — a disabled
   * button is skipped by tab, so it has to be spoken to be heard at all. Cleared whenever nothing is
   * running.
   */
  function explainBarLocks() {
    const why = fetching ? "Stop the fetch first" : busy ? "Stop the download first" : "";
    // Only a button that's actually disabled gets the reason. "Select all" is locked by a save but not
    // by a fetch, so a blanket sentence would have it claiming it's stuck on a job that isn't.
    for (const button of [elements.clearQueueButton, elements.selectAll, elements.clearDoneButton]) {
      if (why && button.disabled) {
        button.setAttribute("aria-description", why);
      } else {
        button.removeAttribute("aria-description");
      }
    }
  }

  /** Reflects selection in the header box and the Download button. */
  function syncSelection() {
    const total = state.clips.length;
    const chosen = state.clips.filter((clip) => clip.selected !== false);
    const visible = visibleClips();

    updateSummary();
    // The box covers the whole queue, not the page you're looking at — which is what its label says,
    // and why ticking it while filtered still takes every clip.
    elements.selectAll.disabled = busy || total === 0;
    elements.selectAll.checked = total > 0 && chosen.length === total;
    elements.selectAll.indeterminate = chosen.length > 0 && chosen.length < total;
    elements.selectAll.setAttribute("aria-label", `Select all ${total.toLocaleString("en-US")} clips in the queue`);
    explainBarLocks();

    if (saveMode === "cancel") return;
    // The number on the button is the number a press would take, so the two can't disagree. It says
    // what the number counts, because "Download 279" on its own reads as a version number as easily
    // as a count.
    //
    // Below the `saveMode` guard rather than in `updateSummary`: a batch calls `updateSummary` through
    // the size probes landing under it, and that would rewrite "Cancel download" back to a Download
    // label over a batch that was still running.
    //
    // The size rides on the button because the button is the press it describes, and both the count and
    // the size are of the *selected* clips. Like the queue's own total, the size waits until every
    // selected clip has been counted, and stays hidden when nothing was ever measured rather than
    // claiming "0 B".
    //
    // `downloadLabel` is shared/boot-state.js's, the same code the server runs to write this label into
    // the HTML before the first paint, so the two can't drift over an empty queue and make the button
    // grow on every blank refresh.
    elements.downloadLabel.textContent = downloadLabel(state.clips);
    elements.downloadButton.disabled = chosen.length === 0 || busy || fetching;
    // Nothing to clear once the queue is empty, so the button is disabled then too.
    elements.clearQueueButton.disabled = busy || fetching || total === 0;
    // Two standing hints about the gap between what's ticked and what a press would take: nothing is
    // ticked at all, or a filter is hiding some of what is. Both are derived from the current selection
    // every pass, so they refresh when it changes and disappear when they stop applying.
    const visibleChosen = visible.filter((clip) => clip.selected !== false).length;
    const selectionMismatch = visibleChosen !== chosen.length || visible.some((clip) => clip.selected === false);
    let hint = "";
    if (chosen.length === 0 && total) {
      hint = "Tick at least one clip to download.";
    } else if (chosen.length && selectionMismatch) {
      const shown = visible.length.toLocaleString("en-US");
      // Two different mismatches, and they want different sentences: everything is ticked but the view
      // is narrowed (a press takes *more* than the screen shows), or the user has unticked clips (a
      // press takes fewer than the queue holds). Neither claims *why* the numbers differ, because a
      // filter and an untick can both be in play at once.
      hint =
        chosen.length === total
          ? `Download will take all ${total.toLocaleString("en-US")} clips in the queue, not just the ${shown} you can see.`
          : `Download will take the ${chosen.length.toLocaleString("en-US")} ticked clips in the queue — this view shows ${shown}.`;
    }
    // The line is shared with job progress and one-off results, so `syncSelection` may only write or
    // clear it when it's empty, when it already holds a hint this function wrote (so that hint can
    // refresh or clear as the selection moves), or when the user has just unticked everything — a fresh
    // act that outranks a passive message. An empty status line is fair game for a standing hint,
    // because anything meant to outlive the next sentence goes to the banner.
    const ours = elements.statusText.textContent === "" || elements.statusText.textContent === selectionHint;
    if (hint && (ours || untickJustHappened)) {
      setStatus(hint);
      selectionHint = hint;
    } else if (ours && selectionHint) {
      // The hint stopped applying — they ticked something, or the filter came off — so take it back.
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
    // SVG elements have no `hidden` IDL property, so toggle the attribute directly.
    elements.downloadIcon.toggleAttribute("hidden", cancel);
    elements.cancelIcon.toggleAttribute("hidden", !cancel);
    elements.downloadButton.classList.toggle("primary", !cancel);
    elements.downloadButton.classList.toggle("danger", cancel);
    if (cancel) {
      // The button is the only way to stop a batch, so it comes back even when a fetch has taken it out
      // of the bar: a row's "Try again" (or another tab's batch) can start a save while a fetch is still
      // running, and a hidden Cancel is a batch nobody can stop.
      elements.downloadButton.hidden = false;
      elements.downloadLabel.textContent = "Cancel download";
      elements.downloadButton.disabled = false;
      return;
    }
    // Back through the same rule `syncDownloadVisibility` applies rather than `syncSelection` alone: a
    // batch can end while a fetch is still running, and the Cancel branch above un-hid the button.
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
    // The same fact drives both controls: a running fetch shows the Cancel and takes the Download out.
    fetchActive = mode === "cancel";
    elements.cancelFetchButton.hidden = !fetchActive;
    syncDownloadVisibility();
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
    // The list leads with whatever's downloading, so a snapshot that changes *which* clips are in
    // flight has to rebuild the rows in their new order; one that only moves a byte counter redraws
    // them where they sit. The sorted in-flight indices are a cheap fingerprint of that.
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
   * A save freezes the rows because it's writing into clips the user is looking at. A fetch is
   * *adding* clips, and the cards it brings in are the thing the user is watching — so its only effect
   * is on the bar's buttons: the bar offers no way to start a batch over a queue that's still being
   * written.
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
    // The button's visibility is one rule shared with `setFetchButtonMode` (see
    // `syncDownloadVisibility`), so the two flags can't disagree about who owns the bar.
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
    // Every surface that reads `busy` has to be redrawn here, because nothing else is guaranteed to
    // repaint it: `setSaveButtonMode("cancel")` returns before a full `render()`, and the first
    // snapshots of a batch carry an empty `active` list, so `setSaveState` takes its cheap redraw
    // rather than a rebuild. The bulk bar and the finished card are the two that a full `render()`
    // owns — the bar's "Remove all failed" would otherwise stay live beside a running batch, and the
    // card outlives the queue, so its Retry is on screen the whole time a batch runs.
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
    // A resolved link moves the clip out of "Waiting for link" and into "Queued", so under either of
    // those chips the visible list and its pager line have to follow. No-op on the "All" chip.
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
    // Unticking from the header box is the same act as unticking a row's box, and gets the same answer.
    if (!selected && state.clips.length) untickJustHappened = true;
    for (const [clip, entry] of rows) {
      if (entry.checkbox) entry.checkbox.checked = clip.selected !== false;
      entry.row.classList.toggle("selected", clip.selected !== false);
    }
    syncSelection();
    // One notification for the whole sweep, carrying the clips it touched: a thousand boxes is one
    // patch, not a thousand.
    if (changed.length) queueChanged("selection", changed);
  }

  // ---- the title filter ----
  //
  // A filter is presentation only: it never touches `state.clips`, so selection and a running save are
  // both unaffected by what's currently on screen. Hiding a clip is not the same as leaving it out of
  // a download.

  function onFilterChanged() {
    filterTerms = parseFilter(elements.filterInput.value);
    elements.filterClear.hidden = elements.filterInput.value === "";
    page = 0; // a narrower list means the page you were on may not exist any more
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

  // ---- the bulk bar and the finished card ----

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

  // Set when the user dismisses the finished card. The card is a state, not a message, so the flag only
  // hides it until the condition lapses and a later batch could bring it back.
  //
  // It rides in `sessionStorage` so a dismissal survives a reload: the card summarizes a batch that's
  // already over, and a refresh that brought it back would re-show something the user already said
  // they'd seen. Same reach as the done fold, and reading it can throw in private mode, so a missing
  // value just means the default: not dismissed.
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
      // A storage that refuses writes only costs the persistence; the in-memory flag still hides the
      // card for this session.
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
      // The state the card reports has lapsed, so the dismissal is spent: a later batch that ends the
      // same way should get its own card. Forget it in storage too, or a fresh tab would inherit a
      // dismissal for a card that no longer exists.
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
    // Retry only means something for failures the queue still holds; a batch's failures that the user
    // has since removed have nothing left to retry.
    elements.finishedRetry.hidden = failed.length === 0;
    if (failed.length) {
      elements.finishedRetry.textContent = `Retry ${failed.length} failed`;
      // The card outlives the queue, not the batch: it shows as soon as the queue empties, which
      // happens while the last clips of a batch are still downloading. Gated like the bulk bar's
      // Retry, so the one retry control that isn't behind `onSaveClicked`'s cancel branch reads the
      // same way. `setBusy` repaints this card for the same reason.
      elements.finishedRetry.disabled = busy;
    }
  }

  // ---- the two pagers ----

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
      // A gap of exactly one page is better spent on the page itself than on an ellipsis. And never
      // before the first number: the run always starts at page 1, so an ellipsis there is a hole in
      // the row rather than a fold.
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
    // "Page 3 of 14" first, because it's the fact you act on; the range second, because it's the fact
    // you check it against.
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
        // The current page is a state, not a destination, so it isn't offered as a button.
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

  // ---- Done this session ----

  // ---- clearing the record ----
  //
  // "Clear done list" empties the record and forgets which clips saved, so those clips can be queued
  // again. It asks nothing: the files stay on disk and re-pasting the profile puts the clips back, so
  // the worst a mis-click costs is a re-fetch.

  // Whether the section was left open last time this tab had one. `sessionStorage` is the right reach
  // (a reload of the same tab keeps it, a fresh tab starts collapsed) and reading it can throw in
  // private mode, so a missing or unreadable value just means the default: closed.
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
    // The chevron's rotation keys off `html.done-open` (set by the head script before first paint), so
    // this keeps that class in step with the toggle rather than touching the section. The section's own
    // open/closed state is the body's `hidden` and the toggle's `aria-expanded`.
    document.documentElement.classList.toggle("done-open", doneOpen);
    elements.doneToggle.setAttribute("aria-expanded", String(doneOpen));
    elements.doneBody.hidden = !doneOpen;
  }
  // Restore the fold before the first render, so a section the user left open isn't drawn shut for a
  // frame. The rows are filled by `render()` a moment later.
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

  function renderDone() {
    const total = state.done.length;
    if (doneDrawn !== total) doneDirty = true;
    // The panel is always on the page: it's a list you go to, so it stays put whether or not there's
    // anything in it yet, rather than being an appendix to the queue that appears and disappears.
    const size = state.done.reduce((sum, clip) => sum + (clip.sizeBytes || 0), 0);
    // Just the numbers. The "cleared when the server restarts" clause lives in its own span beside
    // this one, so a phone can drop it without taking the count with it.
    elements.doneCount.textContent = total
      ? `(${total.toLocaleString("en-US")}${size ? ` · ${formatBytes(size)}` : ""})`
      : "";
    // The button lives on the heading, outside the collapsible body, so it has to be put away by hand:
    // offering to empty a list you can't see (or one that's already empty) is worse than not offering.
    elements.clearDoneButton.hidden = !doneOpen || total === 0;
    // A running batch is moving clips into the record as it goes, and the write scheduler refuses a
    // membership change while it owns the grid — so a clear asked for mid-batch could not land. The
    // button says so instead of pressing to nothing.
    elements.clearDoneButton.disabled = busy;
    // Again rather than earlier: `setBusy` reaches `syncSelection` before this line, so the reason
    // written there was read against the button's previous state.
    explainBarLocks();

    // An empty record has no rows, no header and no pages — just the one line saying so, and only for
    // someone who opened the fold looking for clips that aren't there. The hint about what the two
    // buttons do goes with them: an empty record offers neither.
    elements.doneEmpty.hidden = total !== 0;
    elements.doneHint.hidden = total === 0;
    elements.doneHead.hidden = total === 0;
    elements.doneList.hidden = total === 0;
    if (total === 0) {
      // Nothing to draw, but the row cache still has to be emptied: a clip can only be in one place,
      // and a stale "done" entry would keep a removed clip's row alive in the map.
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
      // A server read can update a card without changing the list's length. Repaint the existing
      // rows so a size, URL, or failure mark cannot remain stale while the count changes.
      for (const [clip, entry] of rows) if (entry.mode === "done") paintRow(clip, entry);
      return;
    }
    doneDirty = false;
    doneDrawn = total;

    // Newest first: the clip saved a moment ago is the one the user would want back, and the server
    // keeps the list oldest-first, so the tail is the head here.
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
    // Remembered so a reload reopens the section the user had left open. Written on every press: the
    // panel stays put whatever the record holds, so a press is always the user's own.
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
    // Taken out while the write is in flight, so a second press can't ask the server twice. The
    // renderer doesn't know when the write lands, so the page calls `clearDoneSettled`.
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
    // The press took the button out; the write has landed, so it comes back — unless a batch started
    // while it was away, in which case the renderer's own rule about `busy` still applies.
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

  // ---- drawing everything ----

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
    // The done list is drawn from `state.done` on every pass. It's cheap when closed (a length and a
    // count) and only rebuilds rows when something actually changed.
    renderDone();
  }

  /**
   * The empty state says different things depending on why nothing is showing: an empty queue needs
   * links, a filtered one just needs the filter cleared.
   */
  /** @param {number} visibleCount @param {number} total */
  function renderEmptyState(visibleCount, total) {
    const filtered = total > 0 && visibleCount === 0;
    // The closing card already says "nothing queued, and here's what got saved", so it takes the empty
    // panel's place rather than stacking under it. Only the empty-queue variant yields: a filter that's
    // simply too tight still needs its "clear the filter" advice, and the card says nothing about one.
    elements.emptyState.hidden = filtered ? false : total > 0 || finishedIsVisible();
    if (filtered) {
      elements.emptyTitle.textContent = "No clips match";
      elements.emptyHint.replaceChildren();
      elements.emptyHint.append("Clear the filter to see all ", String(total), " clip", total === 1 ? "" : "s", ".");
      // The examples teach someone how to fill an empty queue; someone whose filter is too tight needs
      // the opposite advice.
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

  /*
    Move to page `n` (clamped) and redraw.

    It deliberately does *not* scroll: turning a page is a small edit to a list you're already looking
    at, and the pager sits under the list, so a scroll-to-top threw away wherever you'd scrolled.
    `revealGrid` stays for the moments that do want the jump: a fetch that just dropped new clips at
    the top.
  */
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
  // Wired here rather than in main.js because the dismissed flag is this module's business.
  elements.finishedClose.onclick = dismissFinished;

  /** The line under the bar saying what files are called, and how to change it. */
  /** @param {string} text */
  function setFilenameTemplate(text) {
    // `.mp4` and no full stop: the sentence is a file name, and the thing it's compared against on
    // disk has the extension and not the period. The drawer's preview already spells it this way —
    // both are built by shared/filename.js and both append the extension the writer appends.
    //
    // "named like", not "named": what follows is a worked example with a stand-in username and title,
    // not the literal name of any file, so the sentence shouldn't assert it as fact.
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
