// @ts-check

import { formatBytes } from "../lib/format.js";
import { failedClips } from "./queue-rendering.js";
import { PAGE_SIZE } from "./pagination.js";

/** The `sessionStorage` keys holding the session's fold and finished-card preferences. */
const DONE_OPEN_KEY = "medal.doneOpen";
const FINISHED_DISMISSED_KEY = "medal.finishedDismissed";

/** @typedef {import("../app/state.js").Clip} Clip */
/** @typedef {import("./row-rendering.js").RowEntry} RowEntry */

/**
 * Owns the completed-download card, fold, list, and pagination.
 *
 * @param {{
 *   elements: {
 *     finished: HTMLDivElement,
 *     finishedSummary: HTMLParagraphElement,
 *     finishedDir: HTMLParagraphElement,
 *     finishedRetry: HTMLButtonElement,
 *     doneToggle: HTMLButtonElement,
 *     doneHead: HTMLDivElement,
 *     doneBody: HTMLDivElement,
 *     doneCount: HTMLSpanElement,
 *     doneList: HTMLDivElement,
 *     doneHint: HTMLParagraphElement,
 *     doneEmpty: HTMLParagraphElement,
 *     clearDoneButton: HTMLButtonElement,
 *     donePager: HTMLElement,
 *     donePagerInfo: HTMLParagraphElement,
 *     donePagerPrev: HTMLButtonElement,
 *     donePagerNext: HTMLButtonElement,
 *     donePagerPages: HTMLDivElement,
 *   },
 *   state: { clips: Clip[], done: Clip[] },
 *   storage: { getItem: (key: string) => string | null, setItem: (key: string, value: string) => void, removeItem: (key: string) => void },
 *   getBusy: () => boolean,
 *   rows: Map<Clip, RowEntry>,
 *   renderRow: (clip: Clip, mode: "queue" | "done") => HTMLDivElement,
 *   paintRow: (clip: Clip, entry?: RowEntry) => void,
 *   syncActionColumns: () => void,
 *   renderPager: (nav: HTMLElement, info: HTMLParagraphElement, prev: HTMLButtonElement, next: HTMLButtonElement, pages: HTMLDivElement, shown: number, total: number, current: number) => void,
 *   explainBarLocks: () => void,
 * }} options
 */
export function createCompletedRenderer({
  elements,
  state,
  storage,
  getBusy,
  rows,
  renderRow,
  paintRow,
  syncActionColumns,
  renderPager,
  explainBarLocks,
}) {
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
    const failed = failedClips(state.clips);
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
      const busy = getBusy();
      elements.finishedRetry.textContent = `Retry ${failed.length} failed`;
      elements.finishedRetry.disabled = busy;
    }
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
  function markDoneDirty() {
    doneDirty = true;
  }
  /**
   * How many saved clips the rows were last built from.
   *
   * The dirty flag catches a clip whose *contents* changed; this catches one whose *membership* did.
   * A clip moving from the queue to the record mid-batch is done by the save flow, which has no way to
   * reach the flag — so membership has to be checked by counting.
   */
  let doneDrawn = -1;
  let doneSource = state.done;
  let donePage = 0;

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
    const busy = getBusy();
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
    const busy = getBusy();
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

  return { dismissFinished, finishedIsVisible, renderFinished, renderDone, setDoneOpen, onClearDone, clearDoneSettled, applyDonePage, markDoneDirty };
}
