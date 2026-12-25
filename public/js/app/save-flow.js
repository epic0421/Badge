// @ts-check
// Saving the queue: starting a batch, following it, and coming back to one this page lost.
//
// A save runs on the server's clock (see ../../../src/jobs/download-jobs.js), which is what makes
// this file mostly about *watching*. The page asks for a batch, is handed its id, and then polls; a
// refresh, a closed tab, or a second tab costs nothing beyond a re-attach, and a batch that finishes
// with every tab closed still moves its own clips out of the queue and into the done list (see
// `markSaved` in ../../../src/queue/store.js). So the interesting parts here are the page's
// *state* around a batch — what the buttons say, who's allowed to stop it, and which clips the batch
// has written or failed — rather than the transfer itself.
//
// There is no retry list and no retry button, because there is nothing to retry *separately*: a clip
// a batch couldn't write stays in the queue, marked, and pressing Download again takes it with
// whatever else is waiting.
//
// One batch runs at a time, because every save shares the server's single CDN socket pool. That's
// why a second tab's request is refused rather than queued, and why the page's Save button is the
// only way to stop a batch another tab started.
//
// The page's controls come in as collaborators so the whole flow can be driven from a test with no
// page. There's no callback per control: the flow publishes `saving` to `store` and the page's
// subscriber re-syncs everything that depends on it, including the freeze the grid goes behind.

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
 *   `grid`              — the grid's write scheduler (see ./queue.js)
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
 *   grid: { flushPending: () => Promise<void> },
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

// Defaults keep a flow built with no page (a test) callable.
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

/** True while a re-read is in flight, so a fast batch doesn't start four of them at once. */
let savedReading = false;

// Bumped the moment this page stops following a batch. `drainSave` re-adopts the *whole* grid straight
// after that, so a saved-card read still out at that point is answering a question nobody is asking
// any more — and drawing its answer would be actively wrong, because `mergeSavedLists` rebuilds the
// record from exactly the cards it was handed. A read that started when four clips had landed would
// put a four-row record over the complete one the re-read just brought back, and the last clips of the
// batch would vanish from "Done this session" until the next reload.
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
  if (savedReading) return;
  savedReading = true;
  const epoch = batchEpoch;
  try {
    const lists = await loadQueue();
    // The batch may have ended while this read was out. Test it after the await, for the same reason
    // `adoptStoredQueue` does: the answer is only worth drawing if the batch it was read for is still
    // the batch this page is following.
    if (!lists || epoch !== batchEpoch) return;
    const merged = mergeSavedLists(state.clips, state.done, lists.done);
    const changed = merged.done.length !== state.done.length || merged.clips.length !== state.clips.length;
    state.clips = merged.clips;
    state.done = merged.done;
    if (changed) render();
  } finally {
    savedReading = false;
  }
}

/** @param {SaveProgress} progress @returns {(snapshot: Record<string, any>) => void} */
const paintSnapshot = (progress) => (snapshot) => {
  progress.onSnapshot(snapshot);
  setSaveState(snapshot);
  const done = Number(snapshot.done) || 0;
  // Only while the batch is still going. A finished snapshot carries the cards itself, and
  // `drainSave` re-reads the whole queue afterwards, so a read here would be a third look at
  // the same thing.
  if (snapshot.running === false) return;
  // A count that went backwards is a different batch — the counter belongs to the job, and a second
  // save of five clips would otherwise sit under the ten the last one reached and never trip the
  // check below again.
  if (done < savedSeen) savedSeen = 0;
  if (done > savedSeen) {
    savedSeen = done;
    void pullSavedCards();
  }
};

// ---- The page's flags ----
//
// `saving` is this flow's to publish, and it's recomputed from `saveController` for the same reason
// the fetch flow recomputes its own: a flag remembered beside the handle that implies it eventually
// gets forgotten at one of the handle's assignments.
function publishSaving() {
  store.set({ saving: !!saveController });
}

// ---- Saving ----

// While a save is running, this holds the current download's `cancel` so the Save button (and
// Clear) can abort it. It's null once the batch is over. The freeze helpers read it to decide
// whether anything is in flight, so it must be truthy for the whole download.
/** @type {SaveController | null} */
let saveController = null;

// The handle of the batch this page is watching, whether it started it or found it. Held so the
// page can ask it for an immediate answer when the tab comes back to the foreground, and so the
// idle watch can stand down while a faster one is already running.
/** @type {SaveHandle | null} */
let saveHandle = null;

// True from the moment a Download press commits until the batch is actually in flight. `saveController`
// — what the button and `onSaveClicked` read to tell "start" from "cancel" — isn't set until
// `enterSavingState`, which runs after `startSave` has awaited the grid's pending writes. Without this,
// a second press in that await window sees no controller and starts a second batch.
let saveStarting = false;

// True while a resume probe is in flight. Until a probe comes back the page genuinely looks idle to
// `isIdle`, so without this a page that reloaded into a running batch would watch it twice and drive
// one bar from two polls. Declared up here because the boot sequence in ../main.js reaches the probe
// before this file's own definitions are all read.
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
  // Any saved-card read still in flight is now answering for a batch this page has let go of.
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
 * The caller has already locked the page before the request went out (so the button is "Cancel"
 * immediately); this hands the state back on the way out.
 */
/** @param {SaveHandle} download @param {SaveProgress} progress */
async function followSave(download, progress) {
  saveHandle = download;
  const ready = await download.ready;
  // Anything that doesn't end up locking the page has no watch left to refresh.
  if (ready.status !== "attached" && saveHandle === download) saveHandle = null;

  if (ready.status === "gone") {
    // The batch is finished and the server has forgotten it. Nothing to report — the files are
    // already in the downloads folder — but the page has to come back out of its saving state.
    leaveSavingState();
    return;
  }
  if (ready.status === "error") {
    leaveSavingState();
    setStatus(ready.message || "Couldn't reach the server.");
    return;
  }
  if (ready.status === "busy") {
    // Another batch is already running — a second tab's, or one this page lost. The clips the user
    // just ticked were *not* fetched, so the only honest thing is to say so and hand the page back;
    // following the other batch would report its counts as if they were this one's.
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
    // A bug in the download plumbing must not leave the page locked with a stuck "Cancel".
    outcome = { status: "error", message: `Download failed: ${error?.message || error}` };
  }

  if (locked) leaveSavingState();

  // The grid is the user's again. A save replaced it with the batch's own work list, and while that
  // was up the page's own changes were held back — so the working list is restored from the server
  // rather than left showing a finished batch's tiles.
  if (locked) await adoptStoredQueue();
  // And the other tabs get the same invitation this page just took. Every write the grid makes
  // through its scheduler announces itself, but a batch moves its clips queue-to-done on the server,
  // straight past the scheduler — so without this a tab that never attached to the batch is left
  // showing clips that were saved minutes ago as still queued. It can't be left to the idle watch:
  // that asks every five seconds whether a save is *running*, and a short batch is over long before
  // a tick lands. A sibling that answers re-reads for itself, and re-reading does not announce, so
  // this cannot echo back and forth between them.
  if (locked) announceQueue();

  if (outcome.status === "error") {
    setStatus(outcome.message || "Couldn't start the download.");
    return;
  }
  if (outcome.status === "gone") return;
  // The server stopped answering. The batch is probably still running behind it — saying "Saved 0
  // clips" would be a lie either way, so the page says what it actually knows.
  if (outcome.status === "lost") {
    setStatus("Lost touch with the server. The download may still be running — reload to check.");
    return;
  }

  // Only a batch that ran reaches here: `followSave` returns early for "busy", and
  // `lookForRunningSave` only calls this once it has attached, so what's left is "done" and
  // "cancelled" — both of which carry the server's counts. The `??` below is the belt for a server
  // that answered without them, not a way of reaching a shape that has none.
  const tally = /** @type {{ ok?: number, failed?: number, message?: string }} */ (outcome);
  const ok = Number(tally.ok ?? progress.done());
  const bad = Number(tally.failed ?? progress.failed());
  // A batch that never ran reports the reason rather than a count of failures: "Saved 0 clips — 12
  // failed" hides that the output folder couldn't be written to, which is the fixable part.
  if (tally.message && ok === 0) {
    setStatus(tally.message);
    return;
  }
  if (outcome.status === "cancelled") {
    setStatus(`Stopped — ${ok} saved, ${bad} failed before you cancelled.`);
    return;
  }

  const saved = `Saved ${ok} clip${ok === 1 ? "" : "s"} to the downloads folder`;
  // A failed clip is still in the queue, so the sentence points at it rather than offering a button
  // that no longer exists: the user presses Download again, and the clip is where they left it.
  setStatus(bad ? `${saved} \u2014 ${bad} failed, and ${bad === 1 ? "is" : "are"} still in the queue.` : `${saved}.`);
}

/** @param {import("./state.js").Clip[]} [clips] */
async function startSave(clips = selectedClips()) {
  if (!clips.length) {
    setStatus("Tick at least one clip to download.");
    return;
  }
  // A second press must not start a second batch. Two windows have to be closed, and they need
  // different guards because the controller doesn't exist in the first one:
  //
  //   `saveStarting` covers the gap between this function's start and `enterSavingState`, which is
  //   where a fast double click lands — nothing looks busy yet, so the flag has to.
  //   `saveController` covers everything after that, for as long as the batch runs. `onSaveClicked`
  //   turns a press in this window into a cancel, but the finished card's "Retry N failed" calls
  //   `startSave` directly, and the card is visible while a batch is still running as long as the
  //   queue has drained. Without this test a second press reaches the server, takes the `409`, and
  //   `followSave`'s busy branch hands the page back to the user mid-batch.
  if (saveStarting || saveController) return;
  saveStarting = true;

  // Whatever was waiting to be written goes now, and *before* the batch starts: the save owns the
  // grid from here on, so a tick made seconds before pressing Download would otherwise never reach
  // the server — and a clip the server never heard of can't come back marked Downloaded after a
  // reload. Awaited, because a batch that finishes while an add is still in flight would have the
  // server stamp a mark onto a card that isn't there yet.
  try {
    await grid.flushPending();
  } finally {
    // Everything from here to `enterSavingState` is synchronous, so the controller is set in this
    // same turn and the guard can hand over. If the flush threw, the button comes back rather than
    // stranding on a flag nothing will clear.
    saveStarting = false;
  }

  // Clear every clip's batch position before stamping this one's, so a stale position from an earlier
  // batch can't make an unrelated clip read as "downloading" (see `clearBatchIndices`).
  clearBatchIndices();

  // Stamp each clip with its position in the batch, which is the key the snapshot's `active` list
  // uses: a clip can only be called "downloading" when its `index` matches an in-flight task. The
  // order is the batch's own — the server numbers the clips in the order it receives them, and `clips`
  // is that same array.
  clips.forEach((clip, index) => {
    clip.index = index;
  });

  const progress = createProgress(clips.length, setProgress);
  const download = startDownload(clips, { onSnapshot: paintSnapshot(progress) });
  // Locked before the request goes out, so the button is "Cancel" the whole time and nothing else
  // can start.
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

// The idle watch: an idle tab asks whether a save is running, and goes and looks when the answer says
// it is, so a tab that was already open when another tab started a save hears about it. See
// lib/job-watch.js for why that's a poll rather than a doorbell the server rings, and why a page
// already running something of its own stays out of it.
//
// It's stopped while a save is being watched, because at that point the save's own poll (which runs
// far faster) is already asking the same question — and it's restarted when that watch ends.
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
  // A local Download press may have started while this probe was in flight. Do not attach a second
  // view to the batch; the local flow already owns the controls and the poll.
  if (saveController || saveStarting) {
    onSaveAnswer({ status: "detached" });
    return;
  }

  // The first snapshot arrives before `ready` is handled, so whether the bar may be drawn has to be
  // a question the progress tracker asks, not a decision taken once up front.
  let painting = false;
  const progress = createProgress(0, setProgress, () => painting);
  const download = watchRunningDownload({ onSnapshot: paintSnapshot(progress) });
  saveHandle = download;

  const ready = await download.ready;
  // The local press may have landed while the probe was on the wire. Abandon this view without
  // touching the local handle, and spend the boot claim so it cannot leave the page locked.
  if (saveController || saveStarting) {
    download.abandon();
    if (saveHandle === download) saveHandle = null;
    onSaveAnswer({ status: "detached" });
    return;
  }

  // "idle" (nothing was running) and "gone" (it ended before we got here) both mean there's nothing
  // to resume, and an ordinary load is the common case — so neither is worth a status message. The
  // handle has to go either way: `refreshJobWatches` would otherwise poke a watch that has ended.
  if (ready.status !== "attached") {
    if (saveHandle === download) saveHandle = null;
    // Nothing is saving, and this page asked, so the boot claim on `saving` (./boot-locks.js) is spent.
    onSaveAnswer(ready);
    return;
  }

  // A job that finished in the moment between the request and this line has nothing left to watch:
  // locking the page around a batch that's already over would only flash the button.
  const locked = ready.running !== false;
  painting = locked;
  if (locked) {
    // Locked first, so the size probes `restoreQueue` starts know the save owns the progress
    // bar and keep their own count off it (see `linkProgress`).
    enterSavingState(download.cancel);
    // The store carries `saving` now, so the boot claim is spent. Asked after `enterSavingState` on
    // purpose: releasing first would leave a beat with neither the claim nor the flag, and the page's
    // controls would flick open around a batch that is still running.
    onSaveAnswer(ready);
    // The batch's own cards. Without them the progress bar is attached to a batch whose clips nobody
    // can see, and the counts on screen have nothing to point at. Painted before the bar so both
    // appear together — a bar that shows up a frame ahead of the cards it's downloading reads as two
    // separate things happening.
    restoreQueue(ready.clips);
    // Paint now, from the counts the first snapshot carried. It arrived while `painting` was still
    // false, so it was folded into the counts and then dropped — without this the bar stays hidden
    // until the *next* poll, a second and a half of a page that looks like it lost the download.
    progress.paint();
    setStatus("A download is already running — following it.");
  } else {
    // Attached but already over, so it took neither the idle branch nor the saving state — and the
    // claim on `saving` is spent by one of those two, so this exit has to spend it itself. Left
    // unspent, the page keeps a disabled Download button and a locked filename panel with nothing
    // running, and only a reload clears it.
    onSaveAnswer(ready);
  }
  await drainSave(download, progress, { locked });
  // A batch that had already finished never took the saving state, so nothing handed the handle
  // back on the way out.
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
  // The batch's cards carry the server's own indices, but the done list is left as it was — so clear
  // the stale positions first, or a saved clip whose old position matches one of these cards reads as
  // "downloading" (see `clearBatchIndices`).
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
