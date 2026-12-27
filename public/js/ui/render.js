// @ts-check

import { parseFilter } from "../lib/filter.js";
import { MAX_CARDS } from "@shared/queue-limit.js";
import { downloadLabel, summaryLine } from "@shared/boot-state.js";
import { formatBytes } from "../lib/format.js";
import { makeElement } from "./dom.js";
import { createStatusIndicators, failureSentence } from "./status-indicators.js";
import { createPagination, PAGE_SIZE } from "./pagination.js";
import { createRowRenderer } from "./row-rendering.js";
import { visibleClips as visibleClipsForState, stateCounts as stateCountsForState, failedClips as failedClipsForState } from "./queue-rendering.js";
import { createCompletedRenderer } from "./completed-downloads.js";

export { failureSentence };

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
 * What the running batch has in flight for one clip. `bytes` and `total` are absent from a `start`
 * event, so `setSaveState` fills them with 0 on the way in: a bar with no numbers is a bar at zero.
 *
 * @typedef {{ bytes: number, total: number }} ActiveTask
 */

/** The state chips, in the order they're shown. */
/** @type {{ key: ClipState | "all", label: string }[]} */
const CHIPS = [
  { key: "all", label: "All" },
  { key: "queued", label: "Queued" },
  { key: "downloading", label: "Downloading" },
  { key: "failed", label: "Failed" },
  { key: "waiting", label: "Waiting for link" },
];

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


  const { setStatus, getStatus, reportProblem, resolveProblem, setCapNotice, setProgress } = createStatusIndicators(elements);
  const { renderPager } = createPagination({ onPageChosen });



  /** Indices the running batch has in flight, as `index -> { bytes, total }`, filled by setSaveState. */
  /** @type {Map<number, ActiveTask>} */
  const activeTasks = new Map();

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

  const { rows, renderRow, paintRow, repaintRows, syncActionColumns } = createRowRenderer({
    state,
    elements,
    activeTasks,
    getBusy: () => busy,
    markUntick: () => {
      untickJustHappened = true;
    },
    render: () => render(),
    syncSelection: () => syncSelection(),
    queueChanged: (kind, changed) => queueChanged(kind, changed),
    askAgain: (clip) => askAgain(clip),
    retryDownload: (clip) => retryDownload(clip),
    doneAction: (action, clip) => doneAction(action, clip),
  });

  /** The clips the list should show: the chip's state, and the search box's words. */
  /** @type {string[]} */
  let filterTerms = [];
  /** @type {ClipState | "all"} */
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

  function visibleClips() {
    return visibleClipsForState(state.clips, filterTerms, chip, activeTasks);
  }

  /** @returns {Record<ClipState | "all", number>} */
  function stateCounts() {
    return stateCountsForState(state.clips, activeTasks);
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
    activeTasks.clear();
    for (const task of active) activeTasks.set(task.index, { bytes: task.bytes ?? 0, total: task.total ?? 0 });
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
    markDoneDirty();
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


  const failedClips = () => failedClipsForState(state.clips);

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

  const completed = createCompletedRenderer({
    elements,
    state,
    storage,
    getBusy: () => busy,
    rows,
    renderRow,
    paintRow,
    syncActionColumns,
    renderPager,
    explainBarLocks,
  });
  const { dismissFinished, finishedIsVisible, renderFinished, renderDone, setDoneOpen, onClearDone, clearDoneSettled, applyDonePage, markDoneDirty } = completed;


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
