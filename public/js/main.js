// @ts-check

import { state } from "./app/state.js";
import { createStore } from "./lib/store.js";
import { createDraftSync } from "./app/draft.js";
import { createFilenameSettingsSync, LEGACY_STORAGE_KEY } from "./app/filename-settings.js";
import { loadQueue, clearStoredQueue, createQueueSync, mergeStoredLists } from "./app/queue.js";
import { createFetchFlow } from "./app/fetch-flow.js";
import { createSaveFlow } from "./app/save-flow.js";
import { createTabBridge } from "./lib/tab-bridge.js";
import { createRenderer } from "./ui/render.js";
import { createSettingsDrawer } from "./ui/settings-drawer.js";
import { initFilenamePanel, setFilenameLock, markFilenameSaved, templateExample } from "./ui/filename-panel.js";
import { linkRows } from "../../shared/boot-state.js";
import { normalizeLinks } from "./lib/links.js";
import { createBootLocks } from "./app/boot-locks.js";

// Only boot reads get a deadline. Polling and later writes keep their existing retry behavior.
const BOOT_REQUEST_TIMEOUT_MS = 10_000;

const renderer = createRenderer({ state });

const {
  elements,
  render,
  setStatus,
  getStatus,
  setProgress,
  setBusy,
  setFetching,
  setClipSize,
  setClipUrl,
  setCapNotice,
  setSaveButtonMode,
  setSaveState,
  setFetchButtonMode,
  setFilenameTemplate,
  setAllSelected,
  reportProblem,
  resolveProblem,
  resetPage,
  resetFilter,
  revealGrid,
  onQueueChange,
  onLinkAskAgain,
  onRetryDownload,
  onDoneAction,
  onClearDone,
  clearDoneSettled,
} = renderer;

const { linksBox, addButton, downloadButton, clearTextButton, cancelFetchButton, selectAll, templateEditButton } = elements;

const bootLocks = createBootLocks({ elements, filenameLock: setFilenameLock });
bootLocks.apply();

createSettingsDrawer(/** @type {import("./ui/settings-drawer.js").DrawerOptions} */ ({
  drawer: document.getElementById("settings-drawer"),
  backdrop: document.getElementById("drawer-backdrop"),
  closeButton: document.getElementById("drawer-close"),
  openers: [document.getElementById("settings-button"), templateEditButton],
}));

/**
 * The clips a save would take: the ones on the queue the user has left ticked.
 *
 * `startSave` sends this list and the summary and button show its count, so all three agree on what
 * "Download" means. A saved clip isn't in it — it's off the queue until "Download again" puts it back.
 */
const selectedClips = () => state.clips.filter((clip) => clip.selected !== false);

/** The clips a batch has tried and couldn't write — the ones the bulk bar and the finished card act on. */
const failedClips = () => state.clips.filter((clip) => clip.failed === true);

const store = createStore({
  fetching: false,
  saving: false,
  addRunning: false,
});

let clearInFlight = false;


const tabBridge = createTabBridge({
  onQueue: () => adoptStoredQueue(),
  onQueueCleared: () => {
    fetchFlow.onQueueCleared();
    emptyQueueInView();
  },
  onDraft: () => draft.adopt(),
  onFilename: () => void filenameSettings.adopt(),
});

const grid = createQueueSync({
  announce: () => tabBridge.announceQueue(),
  setStatus: reportWriteFailure,
  setCapNotice,
  isLocked: () => store.get("saving"),
});

/**
 * A queue write the server didn't take goes in the banner, not only the status line.
 *
 * "Your queue isn't saved yet" is still true a minute later, and it's the sort of thing the next
 * sentence — usually a size probe finishing — would otherwise erase. It's resolved by the next
 * successful read of the queue (see `adoptStoredQueue`), which is the page's actual evidence
 * that the server is answering again.
 */
/** @param {string} message */
function reportWriteFailure(message) {
  setStatus(message);
  reportProblem("writes", message);
}

const draft = createDraftSync({
  box: linksBox,
  requestTimeoutMs: BOOT_REQUEST_TIMEOUT_MS,
  announce: () => tabBridge.announceDraft(),
  onChanged: () => {
    autoGrowLinks();
    syncFetchButton();
  },
  setStatus: (message) => {
    setStatus(message);
    reportProblem("draft", message);
  },
});

const filenameSettings = createFilenameSettingsSync({
  requestTimeoutMs: BOOT_REQUEST_TIMEOUT_MS,
  announce: () => tabBridge.announceFilename(),
  onChanged: () => {
    initFilenamePanel(filenameSettings);
    setFilenameTemplate(templateExample());
  },
  onSaved: () => {
    markFilenameSaved();
    resolveProblem("settings");
  },
  setStatus: (message) => {
    setStatus(message);
    reportProblem("settings", message);
  },
});

initFilenamePanel(filenameSettings);

onQueueChange((kind, changed) => {
  if (kind === "selection") grid.persistSelection(Array.isArray(changed) ? changed : []);
  else if (kind === "remove" && !Array.isArray(changed)) grid.removeClip(changed);
});

/**
 * Draws the server's two lists over the page.
 *
 * Skipped while this tab is mid-fetch or mid-save: those own the queue, and replacing it underneath
 * them would throw away work in progress. The check is repeated after the request for the same
 * reason — a fetch can start while we're waiting for the answer.
 */
async function adoptStoredQueue({ timeoutMs = 0 } = {}) {
  const generation = grid.generation();
  if (store.get("saving") || store.get("fetching") || grid.hasPendingWrites()) return;
  const lists = await loadQueue({ timeoutMs });
  if (
    !lists ||
    store.get("saving") ||
    store.get("fetching") ||
    generation !== grid.generation() ||
    grid.hasPendingWrites()
  ) {
    return;
  }
  resolveProblem("writes");

  adoptStoredLists(lists);
  resetPage();
  paintBootJobFlags();
  render();

  fetchFlow.sweep();
}

/**
 * Lays the server's cards over both lists, keeping the clip objects the page already has. The merge
 * itself lives in app/queue.js beside the queue's other rules.
 *
 * @param {{ clips?: import("./app/state.js").Clip[], done?: import("./app/state.js").Clip[] } | null} lists
 */
function adoptStoredLists(lists) {
  const merged = mergeStoredLists(state.clips, state.done, lists);
  state.clips = merged.clips;
  state.done = merged.done;
}

const ui = {
  setStatus,
  getStatus,
  setProgress,
  setClipSize,
  setClipUrl,
  setSaveButtonMode,
  setSaveState,
  render,
  resetPage,
  revealGrid,
  onAddAnswer: (/** @type {{ status: string }} */ ready) => {
    if (["attached", "idle", "gone", "detached"].includes(ready.status) && bootLocks.releaseAdd()) syncFlags(store.all());
  },
  onSaveAnswer: (/** @type {{ status: string }} */ ready) => {
    if (["attached", "idle", "gone", "detached"].includes(ready.status) && bootLocks.releaseSave()) syncFlags(store.all());
  },
};

const fetchFlow = createFetchFlow({
  store,
  ui,
  linksBox,
  saveOwnsGrid: () => bootLocks.effective(store.all()).saving,
  allowFetch: () => !clearInFlight,
});

onLinkAskAgain((clip) => fetchFlow.askAgainLink(clip));

const save = createSaveFlow({
  store,
  grid,
  ui,
  selectedClips,
  adoptStoredQueue,
  announceQueue: () => tabBridge.announceQueue(),
});

onRetryDownload((clip) => void save.startSave([clip]));

/**
 * The one place the flags become controls.
 *
 * Every control that depends on what's running is re-synced here, from the snapshot the store just
 * handed over — so a flow finishing a step ends by publishing its flags and gets all of this for
 * free, in one place, in the same order. `setBusy` is derived rather than stored: only a save freezes
 * the rows, because only a save is writing into clips the user is looking at.
 */
/**
 * Turns a flag snapshot into controls. The only place that happens, so a flag can't be half-applied.
 *
 * Every flag read here is the *effective* one: the store's answer, or the server's for as long as this
 * page's own probe has not replaced it (see app/boot-locks.js). Without that, the store's first answer
 * on a reload — "nothing running", because nothing has been asked yet — unlocks what the served markup
 * had correctly locked.
 */
/** @param {{ fetching: boolean, saving: boolean, addRunning: boolean }} snapshot */
function syncFlags(snapshot) {
  const flags = bootLocks.effective(snapshot);
  setBusy(flags.saving);
  setFetching(flags.fetching);
  setFilenameLock(flags.saving);
  syncFetchButton(flags.addRunning);
}

let firstStoreCall = true;

store.subscribe((snapshot) => {
  if (firstStoreCall) {
    firstStoreCall = false;
    return;
  }
  syncFlags(snapshot);
});

/**
 * Gives the renderer the boot answer, once the page has a queue to repaint from.
 *
 * `syncFlags` is deliberately not called at load even though it is the right answer then: `setBusy` and
 * `setFetching` both repaint the summary line and the Download label from the in-memory queue, and at
 * load that queue is empty, so painting it would erase the numbers the server had just written into the
 * HTML. This runs the same thing once the queue has been read back, where the repaint reproduces those
 * strings instead of erasing them. A no-op once the flows have answered and the claims are gone.
 */
function paintBootJobFlags() {
  const flags = bootLocks.effective(store.all());
  if (flags.fetching === store.get("fetching") && flags.saving === store.get("saving") && flags.addRunning === store.get("addRunning")) return;
  syncFlags(store.all());
}

/**
 * The add button, and the bar's "Cancel".
 *
 * The add button is never the cancel control: the bar owns cancelling, because the bar is where the
 * count the fetch is changing is shown. So the button is disabled while a fetch or save is running,
 * or there's nothing typed.
 *
 * `addRunning` is passed in rather than read from the store because the subscriber already holds the
 * snapshot — and because the two flags answer different questions: the links box freezes only while
 * cards are landing, but the action buttons stay locked for the whole job and Cancel stays live.
 */
function syncFetchButton(addRunning = bootLocks.effective(store.all()).addRunning) {
  const { fetching, saving } = bootLocks.effective(store.all());
  const running = addRunning || saving;
  addButton.disabled = running || linksBox.value.trim() === "";
  clearTextButton.disabled = running || linksBox.value.trim() === "";
  linksBox.disabled = fetching;
  const why = fetching ? "Clips are still being fetched" : "";
  for (const control of [linksBox, clearTextButton, addButton]) {
    if (why && control.disabled) control.setAttribute("aria-description", why);
    else control.removeAttribute("aria-description");
  }
  setFetchButtonMode(addRunning ? "cancel" : "idle");
}

/**
 * Tidies the paste, and the server's copy of it with it: the whitespace around it, and the share cruft
 * off each Medal link.
 *
 * Runs only when "Add to queue" is pressed, never as the user types — a caret must not move or a
 * character vanish mid-edit. The lines keep the order they were typed in and nothing is dropped; each
 * Medal link just loses its `?query`/`#fragment`, so the box ends up showing the same link the queue
 * card holds (the server canonicalizes before it fetches, so the card never carried the cruft anyway).
 * A paste pulled out of a chat log also arrives with blank lines at each end, and those are what the
 * box then shows as empty rows, so the outside is trimmed too.
 *
 * The write goes through the draft so the server's copy matches the box. Setting `value` on its own
 * would leave the two disagreeing, and the next reload would put the cruft back.
 */
function tidyLinksBox() {
  const text = normalizeLinks(linksBox.value);
  if (text === linksBox.value) return;
  void draft.setText(text);
  autoGrowLinks();
  syncFetchButton();
}

/**
 * Empties the links box, and the server's copy of it.
 *
 * The write is immediate rather than debounced: a clear that waited 400 ms would leave a window in
 * which a reload refilled the box, and a box the user has just emptied refilling itself reads as the
 * button having failed. Setting `value` doesn't fire `input`, so nothing else would have noticed.
 *
 * "Add to queue" also writes the draft, but only to trim the whitespace around the paste. It never
 * removes a line, so a paste can still be re-fetched after a filter or a partial download.
 */
function onClearTextClicked() {
  void draft.setText("");
  autoGrowLinks();
  setStatus("Cleared the links box.");
  syncFetchButton();
}

async function onClearQueueClicked() {
  if (clearInFlight) return;
  clearInFlight = true;
  try {
    await doClearQueue();
  } finally {
    clearInFlight = false;
  }
}

/**
 * Empties this tab's own view of the queue: the clips, whatever it still owed the server for them,
 * and the filter and page that were showing them.
 *
 * Both halves of a clear call this — the tab that pressed the button, and a sibling that hears about
 * it over the bridge — because the two must end up identical. A sibling can't reach the same place by
 * re-reading the queue: `adoptStoredQueue` deliberately declines to replace a grid a fetch owns, and
 * the tab most likely to be mid-fetch is the tab whose clips this clear is removing.
 *
 * The queue only. "Done this session" is the record of what this server actually wrote to disk, so it
 * outlives the list it came from and "Download again" still works afterwards; the files on disk stay
 * either way. The links box is left alone too — that's "Clear text".
 */
function emptyQueueInView() {
  state.clips = [];
  grid.stopPending();
  resolveProblem("writes");
  resetFilter();
  resetPage();
  render();
}

async function doClearQueue() {
  fetchFlow.onQueueCleared();
  emptyQueueInView();
  // stopPending drops operations not yet sent, but an already-written POST may still be in flight.
  // Let that drain settle before DELETE so it cannot re-add a clip after the clear.
  await grid.flushPending();
  const cleared = await clearStoredQueue();
  if (cleared) {
    tabBridge.announceQueueCleared();
    setStatus("Cleared your queue.");
    return;
  }
  setStatus("Couldn't clear your queue — the server didn't confirm it.");
  await adoptStoredQueue();
}

/**
 * What the done list's two buttons do.
 *
 * "Download again" is an `add`: it copies the clip back onto the queue, so the next Download press
 * takes it with whatever else is waiting, and leaves the row on the list — the row is the record of a
 * save that already happened, and asking for another copy doesn't undo it. "remove" takes just that row
 * out of the record — the file stays on disk, and any other row the same clip holds stays too, because
 * the user deleted the row they were looking at, not every copy of the clip.
 *
 * Both go through the write scheduler rather than fetching directly, so they're ordered against the
 * adds and removes already owed: a "Download again" followed by a remove has to reach the server that
 * way round, or the clip the user just took off the list comes back.
 */
onDoneAction((kind, clip) => {
  if (kind === "download-again") grid.downloadAgain(clip);
  else if (kind === "remove") grid.removeClip(clip);
  else return;
  void grid.flushPending().then(() => adoptStoredQueue());
});

/**
 * "Clear done list".
 *
 * The point is the room it frees: the card cap counts both lists, so a record that only shrinks one
 * row at a time eventually fills the ceiling and refuses every new add. The files on disk are never
 * part of this.
 *
 * The page drops its own copy first so the click answers immediately, then writes and re-reads — the
 * same order "Clear queue" uses. The scheduler announces the change to the other tabs as it lands.
 */
onClearDone(async () => {
  const count = state.done.length;
  state.done = [];
  render();
  const cleared = await grid.clearDone();
  if (cleared) {
    clearDoneSettled(linksBox);
    setStatus(`Cleared ${count.toLocaleString("en-US")} saved clip${count === 1 ? "" : "s"} from the list. The files are still on disk.`);
    await adoptStoredQueue();
    return;
  }
  clearDoneSettled();
  setStatus("Couldn't clear the done list — the server didn't confirm it.");
  await adoptStoredQueue();
});


/**
 * "Retry N failed" is pressing Download over the failed clips: a failed clip never left the queue, so
 * a batch that takes exactly those clips is the whole of it. There's no separate endpoint because
 * there's no separate list.
 */
function retryFailed() {
  const failed = failedClips();
  if (!failed.length) {
    setStatus("Nothing has failed, so there's nothing to retry.");
    return;
  }
  void save.startSave(failed);
}

/**
 * "Remove all failed" in one operation.
 *
 * The server's `remove` takes a list and filters both lists by clip, so this is a single request
 * rather than a queue of them — and one request is one thing that can fail, rather than a hundred of
 * which thirty-seven did.
 */
async function removeFailed() {
  const failed = failedClips();
  if (!failed.length) return;
  state.clips = state.clips.filter((clip) => clip.failed !== true);
  render();
  setStatus(`Took ${failed.length} failed clip${failed.length === 1 ? "" : "s"} off the queue.`);
  grid.removeClips(failed);
  await grid.flushPending();
  await adoptStoredQueue();
}


addButton.onclick = () => {
  tidyLinksBox();
  fetchFlow.onFetchClicked();
};
downloadButton.onclick = save.onSaveClicked;
cancelFetchButton.onclick = () => void fetchFlow.stopFetch();
clearTextButton.onclick = onClearTextClicked;
elements.clearQueueButton.onclick = () => void onClearQueueClicked();
elements.bulkRetry.onclick = () => retryFailed();
elements.bulkRemove.onclick = () => void removeFailed();
elements.finishedRetry.onclick = () => retryFailed();
selectAll.onchange = () => setAllSelected(selectAll.checked);

/**
 * Sizes the links box to exactly what's typed or pasted — it never scrolls.
 *
 * The box's height is its `rows` attribute and nothing else: it doesn't wrap (`white-space: nowrap`)
 * and it doesn't scroll vertically, so `rows` lines is exactly how tall it is. `rows` is also a number
 * the server can compute from the draft text without measuring anything, which is what lets the first
 * paint be the right height (see src/http/boot-state.js) — `style.height` from `scrollHeight` can only
 * be measured after this script has run, so it resizes the box on every refresh.
 */
function autoGrowLinks() {
  const rows = linkRows(linksBox.value);
  if (linksBox.rows !== rows) linksBox.rows = rows;
}

linksBox.addEventListener("input", () => {
  autoGrowLinks();
  syncFetchButton();
  draft.typed();
});


window.addEventListener("pagehide", (event) => {
  if (event.persisted) return;
  grid.flushOnLeave();
  void draft.flushOnLeave();
  tabBridge.close();
  fetchFlow.abortInFlight();
});

/**
 * Wakes the page up when the browser hands it back from the back/forward cache.
 *
 * A page in the bfcache was frozen, not torn down: `pagehide` fired with `persisted`, so nothing above
 * was cancelled and the DOM is exactly as the user left it. What's stale is everything the page learned
 * from the server while it sat there — another tab may have changed the list, and a save may have
 * started, finished or been cancelled. The polls were throttled to nothing, so this asks them now
 * rather than waiting for a tick that may not come for minutes.
 *
 * It deliberately does *not* re-run the whole boot resume: a frozen page is still attached to its save,
 * and attaching a second watch to the same batch would give the page two progress bars counting the
 * same clips.
 */
window.addEventListener("pageshow", (event) => {
  if (!event.persisted) return;
  adoptStoredQueue();
  void draft.adopt();
  void filenameSettings.adopt();
  save.refreshJobWatches();
});


boot();

async function boot() {
  try {
    // The served markup already holds the last draft and template. A failed nonessential read must
    // not keep the queue and the rest of the page locked until another request finishes.
    try {
      await draft.adopt();
    } catch {
    }
    try {
      await loadFilenameSettings();
    } catch {
    }
    autoGrowLinks();
    syncFetchButton();
    try {
      await adoptStoredQueue({ timeoutMs: BOOT_REQUEST_TIMEOUT_MS });
    } catch {
    }
    paintBootJobFlags();
    render();
    resumeRunningJobs();
  } finally {
    document.documentElement.classList.remove("booting");
  }
}

/**
 * Reads the filename template from the server, and carries it over from `localStorage` if that's the
 * only place it exists.
 *
 * The read has to come first: the migration's one question is "does the server already hold a
 * template?", and only the read can answer it. It is awaited so a page that started a download a
 * second after loading names its files with the template the user had already chosen rather than with
 * the defaults.
 *
 * A server we can't reach is not an error worth a message: the drawer is already showing the defaults,
 * and the settings line will say so if the user goes on to change something.
 */
async function loadFilenameSettings() {
  await filenameSettings.adopt();
  await filenameSettings.migrate({
    read: () => {
      try {
        return localStorage.getItem(LEGACY_STORAGE_KEY);
      } catch {
        return null;
      }
    },
    remove: () => {
      try {
        localStorage.removeItem(LEGACY_STORAGE_KEY);
      } catch {
      }
    },
  });
  setFilenameTemplate(templateExample());
}

/**
 * Picks up whatever the server is still doing, and what it was asked to remember.
 *
 * A save and a profile scrape both run on the server's clock (see src/jobs/job-store.js), so a
 * reload doesn't stop them — it only detaches this page.
 *
 * Both watches are a `GET` with no job id, so each attaches to whichever job of its kind is running.
 * When nothing is, the server replies `404` and the watch settles "idle" — the normal case, and not
 * an error. The two are independent: a scrape can be running while a save is, and neither is the
 * other's business.
 *
 * The stored queue is read by `boot()` before this runs, and the job probes start only once it has
 * landed. That order is the whole reason they can coexist: a scrape adds clips to whatever queue is on
 * the page, so a page that probes first and adopts later would fill the queue with a profile's clips
 * and then have them overwritten by the stored one. Adopting first means a scrape's clips land *on top
 * of* the queue, which is what the user sees when they add a profile to a list they already had.
 *
 * A save is the exception and is left alone: a batch replaces the queue with its own work list,
 * because the rows under a progress bar have to be the clips it's counting.
 */
async function resumeRunningJobs() {
  save.startJobWatch();
  save.resumeSave();
  fetchFlow.resumeAdd();
}

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") save.refreshJobWatches();
});
