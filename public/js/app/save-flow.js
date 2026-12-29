// @ts-check

import { state } from "./state.js";
import { startDownload, watchRunningDownload, clipFromCard } from "./download.js";

/** @typedef {import("./download.js").SaveOutcome} SaveOutcome */
import { loadQueue, mergeSavedLists } from "./queue.js";
import { createProgress } from "./save-progress.js";
import { watchServerJobs } from "../lib/job-watch.js";

/**
 * The save side of the page: the Download and Retry buttons, the batch this page is watching, and
 * the idle watch that notices a batch another tab started.
 *
 * Collaborators are the page's controls and the fetch side's one command, which this module must not
 * reach for itself:
 *   `store`             — the page's shared flags (see ../lib/store.js). This flow *writes* `saving`
 *                         and reads `fetching` (the idle watch stands down if a fetch is busy).
 *   `grid`              — the grid's write scheduler (see ./queue.js); flushPending reports whether
 *                         every pending write landed
 *   `ui`                — the page's render controls (see ../ui/render.js): `setStatus`,
 *                         `setProgress`, `setClipSize`, `setSaveButtonMode`, `setSaveState`, `render`,
 *                         `resetPage`. One object because they're one module's exports and always
 *                         travel together.
 *   `selectedClips`     — the clips a Download press would take
 *   `adoptStoredQueue` — re-read the server's grid once a batch has handed the page back (which is
 *                         also the point at which the grid's outstanding sizes and links are swept)
 *   `announceQueue`      — tell the browser's other tabs the grid changed (the tab bridge's
 *                         `announceQueue`). A batch moves every clip it took out of the queue and
 *                         into the record, which is the largest change the grid ever sees, and a
 *                         sibling tab re-reads on this announcement and on nothing else.
 */
/**
 * `store` is the two flags this flow has an opinion about: it writes `saving` and reads `fetching`.
 * Naming them rather than the page's whole set is what lets the compiler say when a flow reaches for
 * a flag it doesn't own.
 */
/** @typedef {import("../lib/store.js").Store<{ fetching: boolean, saving: boolean }>} SaveStore */

/**
 * The render controls this flow drives. Declared here rather than read off `ui/render.js` because
 * that module is one closure and exports nothing until it's split; this is the honest shape of the
 * dependency — the eight controls a save touches, and nothing else.
 *
 * @typedef {{
 *   setStatus?: (message: string) => void,
 *   setProgress?: (fraction: number | null, caption?: string) => void,
 *   setClipSize?: (clip: import("./state.js").Clip, bytes: number, settled?: boolean) => void,
 *   setSaveButtonMode?: (mode: "save" | "cancel") => void,
 *   setSaveState?: (snapshot: Record<string, any>) => void,
 *   render?: () => void,
 *   resetPage?: () => void,
 *   onSaveAnswer?: (ready: { status: string }) => void,
 * }} SaveUi
 */

/** The handle `startDownload` and `watchRunningDownload` both return. */
/** @typedef {ReturnType<typeof startDownload>} SaveHandle */

/** The progress tracker `createProgress` builds for one batch. */
/** @typedef {ReturnType<typeof createProgress>} SaveProgress */

/** What a save has in flight: the control that can stop it. */
/** @typedef {{ cancel: () => Promise<void> | void }} SaveController */

/**
 * `store`, `grid` and `selectedClips` are required rather than defaulted: a save flow that can't
 * publish its flag, flush the grid's pending writes or say what a Download press would take isn't
 * running quietly, it isn't wired up.
 *
 * @param {{
 *   store: SaveStore,
 *   grid: { flushPending: () => Promise<boolean | void> },
 *   ui?: SaveUi,
 *   selectedClips: () => import("./state.js").Clip[],
 *   adoptStoredQueue?: () => Promise<void>,
 *   announceQueue?: () => void,
 * }} deps
 */
export function createSaveFlow({
  store,
  grid,
  ui = {},
  selectedClips,
  adoptStoredQueue = async () => {},
  announceQueue = () => {},
}) {

const {
  setStatus = () => {},
  setProgress = () => {},
  setClipSize = () => {},
  setSaveButtonMode = () => {},
  setSaveState = () => {},
  render = () => {},
  resetPage = () => {},
  onSaveAnswer = () => {},
} = ui;

/**
 * One snapshot, two drawings: the bar's percentage and the rows.
 *
 * `createProgress` owns the bar because it has to hold the counts back until the page knows whether
 * the batch it found is still running. The rows can't be held back the same way — a clip that has
 * started downloading should say so the moment the page learns it — so the same snapshot goes to both,
 * and the renderer takes the per-clip byte counts straight from `active`.
 */
/**
 * The last `done` count this page has pulled the saved cards for.
 *
 * A running snapshot deliberately doesn't carry the saved cards: the page told the server it already
 * holds the batch's work list, so the server stops re-sending it (see `seen` in
 * ../../../src/jobs/download-jobs.js). They only arrive in the *final* snapshot.
 *
 * So the count is the only evidence available mid-batch that a card has changed hands, and this holds
 * the count we last reconciled against — so one read per saved clip, rather than one per poll.
 */
let savedSeen = 0;
let savedJob = "";

/** True while a re-read is in flight, so a fast batch doesn't start four of them at once. */
let savedReading = false;
let savedAgain = false;

let batchEpoch = 0;

/**
 * Moves the clips the server has written out of the queue and into the record, while the batch runs.
 *
 * The server moves each card the moment its file lands (`markSaved`), so `GET /queue` already
 * knows before the page does; the snapshot only says *how many* have landed. Reading the record back
 * on that change is what makes a saved clip leave the list and appear under "Done this session" while
 * the rest of the batch is still going, instead of all of them arriving together at the end.
 *
 * The queue is left alone apart from the clips that moved: mid-batch it's the batch's own work list,
 * and the progress bar is counting it.
 */
async function pullSavedCards() {
  if (savedReading) {
    savedAgain = true;
    return;
  }
  savedReading = true;
  try {
    for (;;) {
      savedAgain = false;
      const epoch = batchEpoch;
      const lists = await loadQueue();
      if (!lists) return;
      if (epoch !== batchEpoch) {
        if (savedAgain) continue;
        return;
      }
      const merged = mergeSavedLists(state.clips, state.done, lists.done);
      const changed = merged.done.length !== state.done.length || merged.clips.length !== state.clips.length;
      state.clips = merged.clips;
      state.done = merged.done;
      if (changed) render();
      if (!savedAgain) return;
    }
  } finally {
    savedReading = false;
  }
}

/** @param {SaveProgress} progress @returns {(snapshot: Record<string, any>) => void} */
const paintSnapshot = (progress) => (snapshot) => {
  if (snapshot.job && snapshot.job !== savedJob) {
    savedJob = snapshot.job;
    savedSeen = 0;
  }
  progress.onSnapshot(snapshot);
  setSaveState(snapshot);
  const done = Number(snapshot.done) || 0;
  if (snapshot.running === false) return;
  if (done < savedSeen) savedSeen = 0;
  if (done > savedSeen) {
    savedSeen = done;
    void pullSavedCards();
  }
};

function publishSaving() {
  store.set({ saving: !!saveController });
}


/** @type {SaveController | null} */
let saveController = null;

/** @type {SaveHandle | null} */
let saveHandle = null;

let saveStarting = false;

let saveResumeInFlight = false;

/**
 * Puts the page in its "a save is running" state. `cancel` is how the button stops it — the batch
 * on the server, not merely this page's view of it.
 */
/** @param {() => Promise<void> | void} cancel */
function enterSavingState(cancel) {
  saveController = { cancel };
  publishSaving();
  stopJobWatch();
  setSaveButtonMode("cancel");
}

/**
 * Drops every clip's batch position.
 *
 * `index` is page-only and survives a save: a clip that saved in an earlier batch keeps the position
 * it had there, and a clip re-asked from the done list is the very same object the page still holds.
 * The renderer calls a clip "downloading" whenever its `index` matches an in-flight task, so a stale
 * position that happens to equal a position in the current batch lights up an unrelated clip — a saved
 * one, or one from the other list — as if it were downloading. Clearing before a batch's own indices
 * are stamped means at most the current batch's clips carry one.
 */
function clearBatchIndices() {
  for (const clip of state.clips) delete clip.index;
  for (const clip of state.done) delete clip.index;
}

/** Hands the page back once a batch is over. */
function leaveSavingState() {
  saveController = null;
  saveHandle = null;
  batchEpoch += 1;
  publishSaving();
  startJobWatch();
  setSaveButtonMode("save");
  setProgress(null);
}

/**
 * Follows a batch this page started to the end: keeps the page in its "saving" state while there's
 * work to do, then reports how it ended.
 *
 * The caller enters the saving state as soon as the batch handle exists; this hands the state back
 * on the way out.
 */
/** @param {SaveHandle} download @param {SaveProgress} progress */
async function followSave(download, progress) {
  saveHandle = download;
  const ready = await download.ready;
  if (ready.status !== "attached" && saveHandle === download) saveHandle = null;

  if (ready.status === "gone") {
    leaveSavingState();
    return;
  }
  if (ready.status === "error") {
    leaveSavingState();
    setStatus(ready.message || "Couldn't reach the server.");
    return;
  }
  if (ready.status === "busy") {
    leaveSavingState();
    setStatus("A download is already running. Wait for it to finish, then save again.");
    return;
  }

  await drainSave(download, progress, { locked: true });
}

/**
 * Waits for a batch to finish and reports the result. Shared by a save this page started and one it
 * found already running on reload, because from here on the two are the same job.
 *
 * `locked` is false when the page never took the "saving" state — a job that had already finished by
 * the time the reload attached — in which case there's no state to hand back and no counts to claim
 * as this page's.
 */
/**
 * @param {SaveHandle} download
 * @param {SaveProgress} progress
 * @param {{ locked: boolean }} options
 */
async function drainSave(download, progress, { locked }) {
  /** @type {SaveOutcome} */
  let outcome;
  try {
    outcome = await download.promise;
  } catch (/** @type {any} */ error) {
    outcome = { status: "error", message: `Download failed: ${error?.message || error}` };
  }

  if (locked) leaveSavingState();

  if (locked) await adoptStoredQueue();
  if (locked) announceQueue();

  if (outcome.status === "error") {
    setStatus(outcome.message || "Couldn't start the download.");
    return;
  }
  if (outcome.status === "gone") return;
  if (outcome.status === "lost") {
    setStatus("Lost touch with the server. The download may still be running — reload to check.");
    return;
  }

  const tally = /** @type {{ ok?: number, failed?: number, message?: string }} */ (outcome);
  const ok = Number(tally.ok ?? progress.done());
  const bad = Number(tally.failed ?? progress.failed());
  if (tally.message && ok === 0) {
    setStatus(tally.message);
    return;
  }
  if (outcome.status === "cancelled") {
    setStatus(`Stopped — ${ok} saved, ${bad} failed before you cancelled.`);
    return;
  }

  const saved = `Saved ${ok} clip${ok === 1 ? "" : "s"} to the downloads folder`;
  setStatus(bad ? `${saved} \u2014 ${bad} failed, and ${bad === 1 ? "is" : "are"} still in the queue.` : `${saved}.`);
}

/** @param {import("./state.js").Clip[]} [clips] */
async function startSave(clips = selectedClips()) {
  if (!clips.length) {
    setStatus("Tick at least one clip to download.");
    return;
  }
  if (saveStarting || saveController) return;
  saveStarting = true;

  try {
    const flushed = await grid.flushPending();
    if (flushed === false) {
      setStatus("The queue changes couldn't be saved. Try again when the server is reachable.");
      return;
    }
  } catch {
    setStatus("The queue changes couldn't be saved. Try again when the server is reachable.");
    return;
  } finally {
    saveStarting = false;
  }

  clearBatchIndices();

  clips.forEach((clip, index) => {
    clip.index = index;
  });

  const progress = createProgress(clips.length, setProgress);
  const download = startDownload(clips, { onSnapshot: paintSnapshot(progress) });
  enterSavingState(download.cancel);
  setProgress(0, `Starting ${clips.length} download${clips.length === 1 ? "" : "s"}…`);
  await followSave(download, progress);
}

/**
 * What to say when a Download press has nothing to take.
 *
 * The button is disabled whenever a save would take nothing, so this is normally unreachable — it's a
 * safety net for the moment the button and this sentence ever disagree, which is why it says the one
 * thing that's always true rather than guessing at why.
 */
function emptySelectionMessage() {
  return state.clips.length
    ? "Tick at least one clip to download."
    : "Nothing is queued. Fetch a profile or paste some links first.";
}

async function onSaveClicked() {
  if (saveController) {
    saveController.cancel();
    return;
  }

  if (!selectedClips().length) {
    setStatus(emptySelectionMessage());
    return;
  }

  startSave();
}

/** @type {ReturnType<typeof watchServerJobs> | null} */
let jobWatch = null;

function startJobWatch() {
  if (jobWatch) return;
  jobWatch = watchServerJobs({
    isIdle: () => !saveController && !store.get("fetching"),
    onLook: () => resumeSave(),
  });
}

function stopJobWatch() {
  if (!jobWatch) return;
  jobWatch.stop();
  jobWatch = null;
}

/** Asks the idle watch and a live save watch now, rather than on their next tick. */
function refreshJobWatches() {
  jobWatch?.refresh();
  saveHandle?.refresh();
}

/**
 * Follows a batch this page found rather than started.
 *
 * A batch in flight is still a batch in flight: the page locks itself the same way a save always
 * locks, and the button becomes the control that stops it. That includes a batch another tab started
 * — only one save runs at a time (they share the one CDN socket pool, so a second buys nothing), so
 * the page can't offer another save while one is running, and the button is the only way to stop the
 * one that is.
 *
 * Called at load, and again every time the idle watch looks. Only one probe is in flight at a time —
 * see `saveResumeInFlight`.
 */
async function resumeSave() {
  if (saveResumeInFlight) return;
  saveResumeInFlight = true;
  try {
    await lookForRunningSave();
  } finally {
    saveResumeInFlight = false;
  }
}

async function lookForRunningSave() {
  if (saveController || saveStarting) {
    onSaveAnswer({ status: "detached" });
    return;
  }

  let painting = false;
  const progress = createProgress(0, setProgress, () => painting);
  const download = watchRunningDownload({ onSnapshot: paintSnapshot(progress) });
  saveHandle = download;

  const ready = await download.ready;
  if (saveController || saveStarting) {
    download.abandon();
    if (saveHandle === download) saveHandle = null;
    onSaveAnswer({ status: "detached" });
    return;
  }

  if (ready.status !== "attached") {
    if (saveHandle === download) saveHandle = null;
    if (ready.status === "idle" || ready.status === "gone") onSaveAnswer(ready);
    return;
  }

  const locked = ready.running !== false;
  painting = locked;
  if (locked) {
    enterSavingState(download.cancel);
    onSaveAnswer(ready);
    restoreQueue(ready.clips);
    progress.paint();
    setStatus("A download is already running — following it.");
  } else {
    onSaveAnswer(ready);
  }
  await drainSave(download, progress, { locked });
  if (saveHandle === download) saveHandle = null;
}

/**
 * Puts the batch's own cards on the page, and closes out the ones that can't be measured.
 *
 * `cards` is the snapshot's clip list, which is the batch's work list as the server holds it — so this
 * is the same grid the progress bar is counting, whether this page started the save, reloaded into it,
 * or opened a fresh tab halfway through.
 *
 * A card with no url is closed out as "no size", which is what stops the summary hinting at a total
 * that isn't coming: there's no file to measure until there's a link.
 *
 * The fetch is deliberately *not* woken here. A disguised clip costs a whole clip page to unlock, and
 * the batch is looking up that link itself — a second buyer would pay for the same page twice. The
 * queue's outstanding work is swept once the batch has handed the page back, by `adoptStoredQueue`.
 *
 * The grid is replaced, not merged. A tab that already shows something — an earlier batch it followed,
 * or a queue it fetched itself — has to show *this* batch, because the progress bar it's about to draw
 * is counting this batch's clips. Leaving the old cards up means a bar reading "3/167" over fifteen
 * tiles that have nothing to do with it.
 *
 * A snapshot with no cards at all is left alone: that's an older server, and wiping a working grid to
 * show nothing would be a worse outcome than a bar with the previous tiles under it.
 */
/** @param {Record<string, any>[] | null | undefined} cards */
function restoreQueue(cards) {
  if (!cards?.length) return;
  clearBatchIndices();
  state.clips = cards.map(clipFromCard);
  resetPage();
  render();
  for (const clip of state.clips) if (!clip.url) setClipSize(clip, 0);
}
  return {
    onSaveClicked,
    /** Starts a batch over `clips` (default: the current selection). */
    startSave,
    /** Picks up a batch the server is still running. Called at load, and whenever the idle watch looks. */
    resumeSave,
    startJobWatch,
    stopJobWatch,
    refreshJobWatches,
  };
}
