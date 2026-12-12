// Saving the collection: starting a batch, following it, and coming back to one this page lost.
//
// A save runs on the server's clock (see ../../../src/jobs/download-jobs.js), which is what makes
// this file mostly about *watching*. The page asks for a batch, is handed its id, and then polls; a
// refresh, a closed tab, or a second tab costs nothing beyond a re-attach, and a batch that finishes
// with every tab closed still records its download marks (see `stampSaved` in
// ../../../src/collection/store.js). So the interesting parts here are the page's *state* around a
// batch — what the buttons say, who's allowed to stop it, and which clips the last batch failed to
// write — rather than the transfer itself.
//
// One batch runs at a time, because every save shares the server's single CDN socket pool. That's
// why a second tab's request is refused rather than queued, and why the page's Save button is the
// only way to stop a batch another tab started.
//
// The page's controls come in as collaborators, exactly as `createCollectionSync` takes its own, so
// the whole flow can be driven from a test with no page. The one thing it doesn't take is a callback
// per control: the flow publishes `saving` to `store` and the page's subscriber re-syncs everything
// that depends on it, including the freeze the grid goes behind while a batch runs.

import { state } from "./state.js";
import { skipDownloaded, isDownloaded } from "./downloaded.js";
import { startDownload, watchRunningDownload, clipFromCard, fetchRetryOffer } from "./download.js";
import { markSaved } from "./collection.js";
import { createProgress } from "./save-progress.js";
import { watchServerJobs } from "../lib/job-watch.js";

/**
 * The save side of the page: the Download and Retry buttons, the batch this page is watching, and
 * the idle watch that notices a batch another tab started.
 *
 * Collaborators are the page's controls and the fetch side's grid helpers, which this module must
 * not reach for itself:
 *   `store`             — the page's shared flags (see ../lib/store.js). This flow *writes* `saving`
 *                         and reads `fetching` (the idle watch stands down if a fetch is busy) and
 *                         `linksFrozen` (whose freeze it inherits when a batch ends).
 *   `grid`              — the grid's write scheduler (see ./collection.js)
 *   `ui`                — the page's render controls (see ../ui/render.js): `setStatus`,
 *                         `setProgress`, `setClipSize`, `setLinksWaiting`, `setRetryButton`,
 *                         `setSaveButtonMode`, `render`, `resetPage`. One object because they're one
 *                         module's exports and always travel together.
 *   `selectedClips`     — the clips a Download press would take
 *   `adoptStoredCollection` — re-read the server's grid once a batch has handed the page back
 *   `missingLinks` / `probeAllSizes` — refilling a resumed batch's cards
 */
export function createSaveFlow({
  store,
  grid,
  ui = {},
  selectedClips,
  adoptStoredCollection = async () => {},
  missingLinks = () => [],
  probeAllSizes = () => {},
} = {}) {

// The render controls, pulled out of `ui` so the body reads the same as when each was its own
// argument. Defaults keep a flow built with no page (a test) callable.
const {
  setStatus = () => {},
  setProgress = () => {},
  setClipSize = () => {},
  setLinksWaiting = () => {},
  setRetryButton = () => {},
  setSaveButtonMode = () => {},
  render = () => {},
  resetPage = () => {},
} = ui;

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
let saveController = null;

// The handle of the batch this page is watching, whether it started it or found it. Held so the
// page can ask it for an immediate answer when the tab comes back to the foreground, and so the
// idle watch can stand down while a faster one is already running.
let saveHandle = null;

// True while a resume probe is in flight. The probe runs at load *and* every time the idle watch
// finds a save, and until the first one comes back the page genuinely looks idle to `isIdle` — so
// without this a page that reloaded into a running batch would start watching it twice and drive
// one progress bar from two polls. Declared up here rather than beside `resumeSave` because the boot
// sequence in ../main.js reaches the probe before this file's own definitions are all read.
let saveResumeInFlight = false;

// The clips the last batch to finish failed to write, as this page last read them off the server.
// The list itself is the server's (see `retryOffer` in ../../../src/jobs/download-jobs.js) — this is
// only the page's copy of the most recent answer, so the button can be drawn without a round trip on
// every click. It's re-read whenever a batch ends, which is the only moment the answer changes.
let retryClips = [];

/**
 * Puts the page in its "a save is running" state. `cancel` is how the button stops it — the batch
 * on the server, not merely this page's view of it.
 */
function enterSavingState(cancel) {
  saveController = { cancel };
  publishSaving();
  // A save is running, so its own poll is asking about it every second and a half; the idle watch
  // would only be asking the same question slower, on top.
  stopJobWatch();
  setSaveButtonMode("cancel");
}

/** Hands the page back once a batch is over. */
function leaveSavingState() {
  saveController = null;
  saveHandle = null;
  publishSaving();
  // The save's own poll was the only thing asking about this batch; now that it's over, the slow
  // idle watch is what notices the next one.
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
async function followSave(download, progress) {
  saveHandle = download;
  const ready = await download.ready;
  // Anything that doesn't end up locking the page has no watch left to refresh.
  if (ready.status !== "attached" && saveHandle === download) saveHandle = null;

  // The server took this batch, so it supersedes the last one's failures and the Retry button stops
  // offering a set that's no longer current. Only now — a "busy" or an error below leaves the set (and
  // the button) untouched, because those clips were never saved and are still worth another go.
  if (ready.status === "attached") {
    retryClips = [];
    setRetryButton(0);
  }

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
async function drainSave(download, progress, { locked }) {
  let outcome;
  try {
    outcome = await download.promise;
  } catch (error) {
    // A bug in the download plumbing must not leave the page locked with a stuck "Cancel".
    outcome = { status: "error", message: `Download failed: ${error?.message || error}` };
  }

  if (locked) leaveSavingState();

  // The grid is the user's again. A save replaced it with the batch's own work list, and while that
  // was up the page's own changes were held back — so the working list is restored from the server
  // rather than left showing a finished batch's tiles.
  if (locked) await adoptStoredCollection();

  // Whatever the batch wrote is now marked on the grid, so this tab shows those clips as downloaded
  // without waiting for a reload. The *server* stamped them itself as each file landed (see
  // `stampSaved` in src/collection/store.js), which is why nothing is written back here: the page is
  // painting an answer it already has. Stamped after the adopt above, because that replaces the grid;
  // stamping before it would be thrown away. The repaint is what turns the marks into a badge and
  // takes the saved clips out of the count.
  if (outcome.saved?.length) {
    const changed = markSaved(state.clips, outcome.saved);
    if (changed.length) render();
  }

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

  const ok = Number(outcome.ok ?? progress.done());
  const bad = Number(outcome.failed ?? progress.failed());
  // A batch that never ran reports the reason rather than a count of failures: "Saved 0 clips — 12
  // failed" hides that the output folder couldn't be written to, which is the fixable part.
  if (outcome.message && ok === 0) {
    setStatus(outcome.message);
    return;
  }
  if (outcome.status === "cancelled") {
    // A cancelled batch stopped early, so its un-saved clips may never have been reached — offering
    // them as "failed" would be wrong, so the server recorded nothing and this re-read comes back
    // empty. Re-read rather than hidden by hand, so the button is the server's answer either way.
    await refreshRetry();
    setStatus(`Stopped — ${ok} saved, ${bad} failed before you cancelled.`);
    return;
  }

  // A finished batch attempted every clip, so its failures can be offered back. The list is asked for
  // rather than tallied from the snapshots this page happened to be watching: the batch ran on the
  // server's clock, and the clips it owes another go for are the same whether this tab saw them fail,
  // reloaded halfway through, or was closed before the batch ended at all.
  const offer = await refreshRetry();
  // Failures Medal caused and nothing can undo — it refused the clip's link, and the link walk hasn't
  // won one since. Asking again is a guaranteed second failure, so they're named instead of offered.
  const permanent = offer?.permanent ?? 0;

  const saved = `Saved ${ok} clip${ok === 1 ? "" : "s"} to the downloads folder`;
  if (!bad) {
    setStatus(`${saved}.`);
  } else if (permanent) {
    setStatus(`${saved} — ${bad} failed, ${permanent} of ${permanent === 1 ? "which has" : "which have"} no downloadable link.`);
  } else {
    setStatus(`${saved} — ${bad} failed.`);
  }
}

async function startSave(clips = selectedClips()) {
  if (!clips.length) {
    setStatus("Tick at least one clip to download.");
    return;
  }

  // The last batch's failures are *not* discarded here. A save can be refused — the server answers
  // "busy" when another batch is already running, or an error when it can't be reached — and on those
  // paths nothing was saved, so the clips the Retry button offers are still exactly the ones worth
  // trying again. Clearing them before the request would drop them on a refusal that changed nothing.
  // The server drops its own offer at the same moment it accepts a batch (see `startJob`), and this
  // page's copy goes in `followSave`, once the server has actually taken this batch.

  // Whatever was waiting to be written goes now, and *before* the batch starts: the save owns the
  // grid from here on, so a tick made seconds before pressing Download would otherwise never reach
  // the server — and a clip the server never heard of can't come back marked Downloaded after a
  // reload. Awaited, because a batch that finishes while an add is still in flight would have the
  // server stamp a mark onto a card that isn't there yet.
  await grid.flushPending();

  const progress = createProgress(clips.length, setProgress);
  const download = startDownload(clips, { onSnapshot: progress.onSnapshot });
  // Locked before the request goes out, so the button is "Cancel" the whole time and nothing else
  // can start.
  enterSavingState(download.cancel);
  setProgress(0, `Starting ${clips.length} download${clips.length === 1 ? "" : "s"}…`);
  await followSave(download, progress);
}

/**
 * What to say when a Download press has nothing to take.
 *
 * Two different empties, and they need different advice. Nothing is ticked, so the fix is to tick
 * something. Or things *are* ticked but "Skip downloaded" is holding every one of them back, so the
 * fix is the checkbox in the header — and saying "tick at least one clip" to someone whose clips are
 * all ticked is just wrong.
 *
 * The summary line already spells this out (see `updateSummary` in ../ui/render.js), so this is a
 * safety net: the button is disabled whenever a save would take nothing, which means the click
 * handler normally can't be reached at all. If those two ever drift apart, the sentence is still right.
 */
function emptySelectionMessage() {
  const ticked = state.clips.filter((clip) => clip.selected !== false);
  if (ticked.length && skipDownloaded() && ticked.every(isDownloaded)) {
    return "Everything ticked is already downloaded. Untick Skip downloaded to download again.";
  }
  return "Tick at least one clip to download.";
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

/**
 * Saves exactly the clips the last batch failed to write (minus the ones that can never succeed).
 *
 * It reuses the ordinary save path with an explicit clip list rather than the current selection, so a
 * retry doesn't disturb what the user has ticked. If another batch is already running, `startSave`
 * reports it and leaves the retry set in place — the button stays so the user can try again once the
 * other batch finishes.
 */
function onRetryFailedClicked() {
  if (saveController) return;
  if (!retryClips.length) {
    setRetryButton(0);
    return;
  }
  startSave(retryClips);
}

/**
 * Re-reads the Retry offer from the server and puts it on the button.
 *
 * Called after every batch, and at load: those are the moments the answer can have changed underneath
 * the page. It's a question rather than a tally because the batch it describes is the server's — a
 * page that reloaded mid-batch, or never existed while it ran, has no snapshots of its own to count.
 *
 * Returns the answer, so the caller can name the clips that can't succeed in its own status line, or
 * `null` when the server didn't answer. A server that can't be reached is not a server saying "there's
 * nothing to retry", so in that case the button is left exactly as it was.
 */
async function refreshRetry() {
  const offer = await fetchRetryOffer();
  if (!offer) return null;
  retryClips = offer.clips;
  setRetryButton(offer.clips.length);
  return offer;
}
// The resume above runs once, at load, so a tab that was already open when another tab started a
// save would never hear about it. This closes that gap: an idle tab asks whether a save is running,
// and goes and looks when the answer says it is. See lib/job-watch.js for why that's a poll rather
// than a doorbell the server rings, and why a page already running something of its own stays out
// of it.
//
// It's stopped while a save is being watched, because at that point the save's own poll (which runs
// far faster) is already asking the same question — and it's restarted when that watch ends, so a
// tab that was following a batch is ready for the next one.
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
 * Called at load, and again every time the doorbell rings. Only one probe is in flight at a time:
 * the boot probe and the connection's opening frame both fire immediately, and until the probe
 * comes back the page genuinely looks idle to `isIdle`, so without the `saveResumeInFlight` guard
 * above a page that reloaded into a running batch would attach to it twice.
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
  // The first snapshot arrives before `ready` is handled, so whether the bar may be drawn has to be
  // a question the progress tracker asks, not a decision taken once up front.
  let painting = false;
  const progress = createProgress(0, setProgress, () => painting);
  const download = watchRunningDownload({ onSnapshot: progress.onSnapshot });
  saveHandle = download;

  const ready = await download.ready;
  // "idle" (nothing was running) and "gone" (it ended before we got here) both mean there's nothing
  // to resume, and an ordinary load is the common case — so neither is worth a status message. The
  // handle has to go either way: `refreshJobWatches` would otherwise poke a watch that has ended.
  if (ready.status !== "attached") {
    if (saveHandle === download) saveHandle = null;
    return;
  }

  // A job that finished in the moment between the request and this line has nothing left to watch:
  // locking the page around a batch that's already over would only flash the button.
  const locked = ready.running !== false;
  painting = locked;
  if (locked) {
    // Locked first, so the size probes `restoreCollection` starts know the save owns the progress
    // bar and keep their own count off it (see `linkProgress`).
    enterSavingState(download.cancel);
    // The batch's own cards. Without them the progress bar is attached to a batch whose clips nobody
    // can see, and the counts on screen have nothing to point at. Painted before the bar so both
    // appear together — a bar that shows up a frame ahead of the cards it's downloading reads as two
    // separate things happening.
    restoreCollection(ready.clips);
    // Paint now, from the counts the first snapshot carried. It arrived while `painting` was still
    // false, so it was folded into the counts and then dropped — without this the bar stays hidden
    // until the *next* poll, a second and a half of a page that looks like it lost the download.
    progress.paint();
    setStatus("A download is already running — following it.");
  }
  await drainSave(download, progress, { locked });
  // A batch that had already finished never took the saving state, so nothing handed the handle
  // back on the way out.
  if (saveHandle === download) saveHandle = null;
}

/**
 * Puts the batch's own cards on the page, and refills whatever they still need.
 *
 * `cards` is the snapshot's clip list, which is the batch's work list as the server holds it — so
 * this is the same grid the progress bar is counting, whether this page started the save, reloaded
 * into it, or opened a fresh tab halfway through. That's why nothing is stored any more: the server
 * already had to remember what it's saving, and a second copy of that list in web storage was a
 * thing to keep in step rather than a feature.
 *
 * Only the clips come back, never the work: `clipFromCard` leaves out `sizeQueued` and `linkWaiting`,
 * so the sizes are re-probed here rather than left waiting on a probe that died with an old page.
 *
 * The link walk is deliberately *not* restarted. A disguised clip costs a whole clip page to unlock
 * and the walk is slow by design; a save is using the same socket pool right now, and starting a walk
 * underneath it would slow the download the user is actually waiting on. So a card whose link this
 * page never got says "no link yet" — the same honest wording a cancelled walk leaves behind — and
 * its size is closed out so the summary stops hinting at a total that isn't coming. (The batch is
 * looking up that link itself; it just has no reason to tell the page it did.)
 *
 * The grid is replaced, not merged. A tab that already shows something — an earlier batch it
 * followed, or a collection it fetched itself — has to show *this* batch, because the progress bar
 * it's about to draw is counting this batch's clips. Leaving the old cards up means a bar reading
 * "3/167" over fifteen tiles that have nothing to do with it.
 *
 * A snapshot with no cards at all is left alone: that's an older server, and wiping a working grid
 * to show nothing would be a worse outcome than a bar with the previous tiles under it.
 */
function restoreCollection(cards) {
  if (!cards?.length) return;
  state.clips = cards.map(clipFromCard);
  resetPage();
  render();
  probeAllSizes();

  const stranded = missingLinks();
  setLinksWaiting(stranded, false);
  for (const clip of stranded) setClipSize(clip, 0);
}
  return {
    /** Re-reads the server's Retry offer and redraws the button. Called at load and after each batch. */
    refreshRetry,
    onSaveClicked,
    onRetryFailedClicked,
    /** Starts a batch over `clips` (default: the current selection). */
    startSave,
    /** Picks up a batch the server is still running. Called at load, and whenever the idle watch looks. */
    resumeSave,
    startJobWatch,
    stopJobWatch,
    /** Asks the idle watch and a live save watch now, rather than on their next tick. */
    refreshJobWatches,
  };
}
