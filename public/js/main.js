// @ts-check
// The wiring: the page's controls, and the two long-running jobs they start.
//
// The jobs themselves live in app/fetch-flow.js and app/save-flow.js. Both are built by a factory and
// handed the page's controls as collaborators, the same way app/queue.js's write scheduler does — which
// is what lets either half be driven from a test with no DOM.
//
// What they are *not* handed is a callback per control. The page-wide flags everything keys off (a fetch
// running, a save running) live in one observable (`lib/store.js`) that each flow writes and this file
// watches; the subscriber below is the only thing that turns those flags into buttons.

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

// `createRenderer` owns the element handles, the row map, the two page counters and the filter. It's
// handed `state` rather than a clip list because the lists are replaced wholesale (a re-read, a clear),
// and a renderer holding a snapshot of them would be drawing last week's queue.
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

// What the server said was running when it sent this page, and the locks that follow from it. Built and
// applied here, at load, rather than in `boot()`: `boot()` waits on the remembered draft before it does
// anything, and a frame spent waiting is a frame the page would otherwise spend unlocked.
const bootLocks = createBootLocks({ elements, filenameLock: setFilenameLock });
bootLocks.apply();

// The drawer's own elements, not the renderer's: nothing in ui/render.js draws inside the dialog.
// Nothing holds the result — the call is the setup, and it wires the drawer's own handlers.
// One cast over the whole object rather than four over the lookups: ./queue-layout.test.js pins the
// `openers` array as a literal, so the ids inside it can't each carry their own element type.
createSettingsDrawer(/** @type {import("./ui/settings-drawer.js").DrawerOptions} */ ({
  drawer: document.getElementById("settings-drawer"),
  backdrop: document.getElementById("drawer-backdrop"),
  closeButton: document.getElementById("drawer-close"),
  // Whichever of the two was pressed is where the focus goes on the way out.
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

// ---- The page's flags ----
//
// Three booleans decide almost everything the controls do. They live here, in one observable, because
// each has exactly one writer (a flow) and several readers (the sync helpers below, the write
// scheduler, the leave handler).
//
// `busy` is deliberately *not* stored. It's the same question as "is a save holding the list frozen",
// and a flag that's always derivable from another is a flag that eventually disagrees with it.
//
// `fetching` and `addRunning` are the two halves of "is a fetch going", kept apart because the controls
// want different answers. `fetching` means clips are still arriving, which is the only thing that makes
// a Download press or a new paste unsafe. `addRunning` means there's a fetch to stop, which is what the
// bar's Cancel is for — a fetch that's only measuring files is still stoppable, even though nothing
// about it makes a Download press unsafe.
const store = createStore({
  fetching: false,
  saving: false,
  addRunning: false,
});

// ---- The queue and the draft, as the server holds them ----
//
// Both live on the server, one per instance (see ../../../src/queue/store.js and
// ../../../src/routes/draft.js). That's what makes a reload, a duplicated tab, and a tab opened hours
// later all draw the same queue and show the same typed text without anything being copied between
// them.
//
// The queue is changed by *operations* — add these clips, tick these, record these sizes, put this
// saved clip back — and never by a page handing over a whole queue, so a tab whose view is a minute
// out of date can't undo a link a job paid for. The draft is changed by replacing the whole string,
// which is the only thing that makes sense of a text box.
//
// `BroadcastChannel` carries the announcement to this browser's other tabs, so a change lands
// instantly rather than on their next load. The server is still the source of truth — the channel only
// says "come and look" — so a tab that missed the message converges by asking.

const tabBridge = createTabBridge({
  // A sibling changed the queue. Re-read it rather than trying to apply their change here: two tabs
  // inventing the same merge is how the two of them drift apart.
  onQueue: () => adoptStoredQueue(),
  // A sibling emptied the queue. In this order: stop drawing the jobs this tab was following, then
  // empty the grid the clear took away. The grid is emptied rather than re-read: `adoptStoredQueue`
  // deliberately declines to replace a queue while a fetch owns it, and a tab mid-read is exactly the
  // tab whose clips a clear removes. A clear is the one queue change whose answer is already known.
  onQueueCleared: () => {
    fetchFlow.onQueueCleared();
    emptyQueueInView();
  },
  // A sibling changed the links box. Whether this tab adopts is the draft sync's call, not this one's:
  // a box the user is typing in is not overwritten, however the change arrived.
  onDraft: () => draft.adopt(),
  // A sibling changed the filename template. Unlike the links box there's nothing to protect here: the
  // drawer is a renderer of the server's settings and has no half-finished edit of its own.
  onFilename: () => void filenameSettings.adopt(),
});

// When the writes happen, and what happens when the server refuses one, lives in app/queue.js
// beside the writes it drives. It takes its collaborators here, the only place the page's own state
// is visible to it.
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

// The links box's text, same arrangement: the debounce, the byte cap and the rule about not
// overwriting a box the user is in all live in app/draft.js.
const draft = createDraftSync({
  box: linksBox,
  announce: () => tabBridge.announceDraft(),
  // Replacing the box's text from the server changes whether there's anything to add.
  onChanged: () => {
    autoGrowLinks();
    syncFetchButton();
  },
  // "Your links box won't come back after a reload" is a problem that outlives the next sentence, so
  // it's the banner's, not the status line's.
  setStatus: (message) => {
    setStatus(message);
    reportProblem("draft", message);
  },
});

// The filename template, same arrangement: the read, the debounced write, and the rule about putting
// the drawer back when the server refuses all live in app/filename-settings.js. The drawer's section
// (ui/filename-panel.js) repaints whenever `onChanged` fires.
const filenameSettings = createFilenameSettingsSync({
  announce: () => tabBridge.announceFilename(),
  onChanged: () => {
    initFilenamePanel(filenameSettings);
    setFilenameTemplate(templateExample());
  },
  // The drawer is over a backdrop, so the status line it would otherwise rely on is out of sight:
  // the confirmation belongs in the drawer's own header. A success is also the proof that whatever
  // problem the banner was reporting has gone away.
  onSaved: () => {
    markFilenameSaved();
    resolveProblem("settings");
  },
  setStatus: (message) => {
    setStatus(message);
    reportProblem("settings", message);
  },
});

// Painted once from the defaults before anything is read, so the section is wired to the sync — and so
// `setFilenameLock` has something to repaint — from the first frame rather than from whenever the
// first `GET` lands.
initFilenamePanel(filenameSettings);

// The renderer reports *what changed*; this decides which operation that is. Only three of the
// renderer's changes are the page's to persist: a tick, a removal, and a clip added by a paste.
// Everything else it reports (a re-render, a filter, a re-read) is the page reacting to the server,
// and sending anything back for those lets a stale tab overwrite a newer one.
//
// The `Array.isArray` tests are the compiler's, not the page's: the renderer's one `changed` argument
// is a list for a sweep of tick boxes and a single clip for a removal, and this is the only form it
// narrows a shared parameter with. Both branches already held that way.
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
async function adoptStoredQueue() {
  if (store.get("saving") || store.get("fetching")) return;
  const lists = await loadQueue();
  if (!lists || store.get("saving") || store.get("fetching")) return;
  // The server answered, and told us what it has. That's the evidence a refused write was waiting
  // for: whatever the scheduler still owes, this read says what actually landed.
  resolveProblem("writes");

  adoptStoredLists(lists);
  resetPage();
  render();

  // Everything the queue still owes, not the clips this page happens to be holding: the server knows
  // which cards have no size and which are still missing a disguised clip's link, and a page that has
  // just read the queue back is in no position to say.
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

// ---- The two flows ----
//
// Everything "Fetch clips" starts is in app/fetch-flow.js; everything "Download" starts (a batch, its
// progress bar, and the idle watch that notices another tab's batch) is in app/save-flow.js.
//
// They don't need each other: each publishes its own flag and reads the other's from the store, so they
// can be built in either order and nothing has to be deferred. A save doesn't ask the fetch for
// anything — the grid it hands back is swept by `adoptStoredQueue`, which is the page's business.
//
// The render controls go across as one `ui` object rather than a dozen loose arguments: they're all
// exports of ../ui/render.js, they always travel together, and bundling them keeps each factory's
// signature a handful of named collaborators instead of a wall.
const ui = {
  setStatus,
  // The fetch flow needs this to withdraw its own live progress line: the status line is shared, so a
  // sentence something else has spoken over is that message's to keep, not the fetch's to clear.
  getStatus,
  setProgress,
  setClipSize,
  setClipUrl,
  setSaveButtonMode,
  setSaveState,
  render,
  resetPage,
  revealGrid,
  // The two answers that end the boot claims. A flow's flags are published before these are called, so
  // dropping a claim here can't uncover a gap: the store is already holding the truth.
  //
  // Each re-syncs by hand rather than waiting for a notification, because `store.set` only notifies on
  // a *change* — and the common case is a probe that says "nothing running", which changes nothing and
  // so would never hand the controls back.
  onAddAnswer: () => {
    if (bootLocks.releaseAdd()) syncFlags(store.all());
  },
  onSaveAnswer: () => {
    if (bootLocks.releaseSave()) syncFlags(store.all());
  },
};

const fetchFlow = createFetchFlow({ store, ui, linksBox });

// A refused clip is left alone for a day, so the row's "ask again" is the only way to say "now".
// Registered after the flow exists because the renderer owns the button and the flow owns the fetch.
onLinkAskAgain((clip) => fetchFlow.askAgainLink(clip));

const save = createSaveFlow({
  store,
  grid,
  ui,
  selectedClips,
  adoptStoredQueue,
  announceQueue: () => tabBridge.announceQueue(),
});

// A failed clip stays in the queue, so the row's "try again" is a batch that takes just that clip —
// the same thing "Retry N failed" does for the whole set. Registered here rather than in the flow
// because the renderer owns the button and the flow owns the batch.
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
  // A fetch locks nothing in the rows — the cards it brings in are the point — but it does lock the
  // bar: starting a batch over a queue that's still being written is a batch over the wrong clips.
  setFetching(flags.fetching);
  // Only a save locks the file-name section, because only a save reads the name while it runs: a batch
  // builds every file name up front, so changing it mid-download would leave the files on disk with
  // names the drawer no longer shows.
  setFilenameLock(flags.saving);
  syncFetchButton(flags.addRunning);
}

// The store calls a new subscriber the instant it registers, with whatever the page knows at that
// moment — and before any flow has asked the server anything, what the page knows is "nothing running".
// That first call used to unlock the add side the served markup had just locked, which is the flash this
// corner of the page exists to prevent. So it is skipped: the markup and the locks applied at load are
// the page's first answer, and the first *change* is the first one worth painting.
//
// It is skipped here rather than by seeding the store with the boot answer, because `set` only notifies
// on a change — seeding would make the flows' first honest "nothing is running" a change, and the
// repaint that follows would wipe the summary line and the Download label the server had painted.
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
 * count the fetch is changing is shown. So the button is simply disabled while clips are arriving or
 * there's nothing typed.
 *
 * `addRunning` is passed in rather than read from the store because the subscriber already holds the
 * snapshot — and because the two flags answer different questions: the add side freezes while cards are
 * still landing, but the bar's Cancel is live for as long as there's a fetch to stop.
 */
function syncFetchButton(addRunning = bootLocks.effective(store.all()).addRunning) {
  const { fetching, saving } = bootLocks.effective(store.all());
  const running = fetching || saving;
  // The box is frozen rather than merely greyed so a caret can't land in it mid-fetch: a paste aimed at
  // a grid that's still being written is the one thing a fetch can't use.
  addButton.disabled = running || linksBox.value.trim() === "";
  // Same rule as the Add button, so the two can't disagree about whether there's anything to act on.
  clearTextButton.disabled = running || linksBox.value.trim() === "";
  linksBox.disabled = fetching;
  // A disabled control is a mystery when the screen never states the reason, and this lock is the one
  // the user didn't ask for — they clicked nothing, the page just reopened onto a job. So the add side
  // says what's holding it, in the same words the bar's own button uses. The reason goes on
  // `aria-description` rather than a tooltip: a disabled control is skipped by tab, so it only reaches
  // someone using a keyboard if it's spoken.
  const why = fetching ? "Clips are still being fetched" : "";
  for (const control of [linksBox, clearTextButton, addButton]) {
    if (why && control.disabled) control.setAttribute("aria-description", why);
    else control.removeAttribute("aria-description");
  }
  // The bar's cancel control is its only control while a fetch runs — Download is taken out of the bar
  // by the renderer for exactly that reason.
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

// True while a clear is in flight: the handler waits on the server, so without this a second click
// during that gap would fire a second DELETE and announce a clear the first one hasn't settled.
let clearInFlight = false;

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
  // Any operation still owed belongs to clips that are about to be gone; sending it after the clear
  // would put them back on the server's queue.
  grid.stopPending();
  // Which is also what makes "your queue isn't saved yet" false: the writes it was complaining about
  // have been dropped rather than left waiting.
  resolveProblem("writes");
  // A filter that was matching 900 clips matches nothing now, and a page 40 of a list that no longer
  // exists is a blank screen rather than the "your queue is empty" card.
  resetFilter();
  resetPage();
  render();
}

async function doClearQueue() {
  // Stop following anything in flight first, and stop drawing what it sends next: a snapshot that
  // lands a moment later would put back the clips this clear is deleting. Publishing the flags is what
  // hands the page back. The server cancels the fetch itself, because the grid it's writing into is the
  // thing that has gone away — and that's a fact about every tab at once, not this one.
  //
  // `onQueueCleared` rather than `abortInFlight`: it's the same call a sibling tab makes when it hears
  // about the clear, which is what keeps the two tabs' behaviour identical.
  fetchFlow.onQueueCleared();
  emptyQueueInView();
  // The queue is the browser's, not this tab's, so the announcement is what makes the other tabs empty
  // themselves immediately rather than on their next load.
  //
  // "queue-cleared" rather than the ordinary "queue" announcement, because a sibling can't answer a
  // clear by re-reading: a tab mid-fetch deliberately declines to adopt a queue while the fetch is
  // going, so it would ignore the message and then draw the clips its own next snapshot hands it. A
  // clear is the one queue change a tab has to *act* on.
  //
  // Wait for the server to confirm the grid is empty before telling the other tabs. Announcing first
  // would have a sibling empty a queue the server hasn't cleared yet, and if the clear fails outright
  // the others must not be told about a clear that didn't happen.
  const cleared = await clearStoredQueue();
  if (cleared) {
    tabBridge.announceQueueCleared();
    setStatus("Cleared your queue.");
    return;
  }
  // The grid was emptied in the page before the write, so a refused clear leaves this tab showing an
  // empty queue over a server that still holds every clip — and the next read puts them all back with
  // no explanation of why they returned. Re-reading now is the same recovery "Clear done list" makes on
  // the same failure: the user sees what they had, and can press the button again.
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
  // The write is awaited before the page re-reads, and the scheduler announces the change to the
  // other tabs as it lands (see `drain` in app/queue.js). Adopting first would read back the
  // lists as they were a moment ago and paint the clip the user just took off the list straight back
  // onto it.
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
    // Focus can't stay on a button inside a section that has just collapsed, so it goes to the box the
    // user would type in next.
    clearDoneSettled(linksBox);
    setStatus(`Cleared ${count.toLocaleString("en-US")} saved clip${count === 1 ? "" : "s"} from the list. The files are still on disk.`);
    await adoptStoredQueue();
    return;
  }
  // Either a save owns the grid, or the server wouldn't take the write. Either way the record comes
  // back on the next read, and the button comes back with it so the user can see it didn't happen.
  clearDoneSettled();
  setStatus("Couldn't clear the done list — the server didn't confirm it.");
  await adoptStoredQueue();
});

// ---- the bulk bar and the finished card ----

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
  // The page drops them first, so the list the user is looking at answers the click immediately; the
  // re-read below is what makes the page's view the server's view rather than a guess about it.
  state.clips = state.clips.filter((clip) => clip.failed !== true);
  render();
  setStatus(`Took ${failed.length} failed clip${failed.length === 1 ? "" : "s"} off the queue.`);
  grid.removeClips(failed);
  await grid.flushPending();
  await adoptStoredQueue();
}

// ---- Page setup ----

addButton.onclick = () => {
  // Tidied before the links are read, so the box, the draft and the job all see the same paste.
  tidyLinksBox();
  fetchFlow.onFetchClicked();
};
downloadButton.onclick = save.onSaveClicked;
cancelFetchButton.onclick = () => fetchFlow.stopFetch();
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
  // Remembered on the server as it goes (debounced), so a reload — or a second tab, or a second
  // browser — finds the same draft.
  draft.typed();
});

// ---- Leaving the page ----
//
// Everything long-running is a job on the server's clock — the save, the profile read, the
// pasted-link lookup, the link walk and the size pass — so leaving the page doesn't stop any of them.
// It only detaches this page, and the next load picks them up again (see `resumeRunningJobs` below).
// Cancelling them here would undo the whole point of that: a tab that merely joined another tab's job
// must not stop it by closing.
//
// That's also why there's no "are you sure?" prompt: every job outlives the tab, the list is the
// server's, and a refresh loses nothing. What's left to do on the way out is flush the writes that
// haven't reached the server and stop the polls.

window.addEventListener("pagehide", (event) => {
  // Only when the page is really going away (a refresh, a close, a navigation) — not when it's
  // merely frozen for the back/forward cache, where it may come straight back with its jobs intact.
  if (event.persisted) return;
  // A change that hasn't reached the server yet is a change that's about to be lost. This is the one
  // moment where waiting is worth less than the round trip it costs, so anything still owed goes out
  // now rather than being cancelled with the page — including a write that gave up retrying, which
  // keeps its place in the queue precisely so this is the last chance it gets.
  // `keepalive` is what lets the request outlive the page at all — without it the browser is free
  // to drop the write the instant it starts unloading. It's size-gated inside the client, because the
  // browser *fails* (not downgrades) a keepalive request over its 64 KiB budget. An operation is a
  // handful of clips, so it nearly always fits — which is another reason the page doesn't send grids.
  grid.flushOnLeave();
  // The same for the links box: the debounce means the last few seconds of typing may not have gone
  // out yet, and a reload is exactly the thing a draft exists to survive.
  void draft.flushOnLeave();
  // The BroadcastChannel is this tab's only handle on its siblings, and a tab that's gone away has no
  // business holding one: an unclosed channel keeps the tab's message port alive in the browser until
  // the document is collected, which is exactly the thing that makes a "torn down" page linger.
  tabBridge.close();
  // The in-page work dies with the page anyway; aborting it here is what stops a half-finished pass
  // trying to paint into a DOM that's already gone.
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
  // Another tab may have changed the links box while this one sat frozen. Whether this tab adopts is
  // the draft sync's call — a box the user is standing in is not overwritten.
  void draft.adopt();
  void filenameSettings.adopt();
  save.refreshJobWatches();
});

// ---- Boot ----

// The box comes back with whatever was typed into it last, because pasted links are the user's own
// text and nothing on the server can be re-derived from them. The queue is the other thing that comes
// back, and it comes back from the server: `resumeRunningJobs` below draws a batch's own clip list
// when a save is in flight, and the queue and done list otherwise.
//
// The draft is awaited, and asked for *before* the Add button is enabled: the button's disabled state
// depends on whether the box is empty, so there is exactly one order in which it's never wrong about
// the box.
boot();

async function boot() {
  await draft.adopt();
  await loadFilenameSettings();
  autoGrowLinks();
  // The store's subscriber already ran once at boot and synced everything, but it did so before the
  // remembered draft was put back in the box — and the Add button's disabled state depends on the box
  // being empty. So this one is asked again, now that it isn't.
  syncFetchButton();
  // The queue is read *before* the first render, not after it. Rendering first would paint an empty
  // queue — clearing the summary line, emptying the Download label and raising the "your queue is
  // empty" panel — and then move every one of those elements a moment later, over a correct first
  // paint the server had already made in the HTML it sent (see src/http/boot-state.js).
  //
  // `adoptStoredQueue` renders when it succeeds, and `render()` below still runs when it doesn't — a
  // queue the server won't answer for is an empty queue, which is what the markup already shows.
  await adoptStoredQueue();
  // The queue is on the page, so the renderer can be told about the jobs the server named in the
  // markup. Before this point it can't: both of its flags repaint the summary line and the Download
  // label from a queue that isn't here yet. After it, the repaint reproduces what the server painted
  // rather than erasing it — and until the probes below are answered, this is the only thing keeping
  // "Clear queue" and "Select all" out of reach over a fetch that is still writing the grid.
  paintBootJobFlags();
  render();
  resumeRunningJobs();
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
  // Both accessors are guarded because `localStorage` is a *throwing* accessor: Firefox raises
  // `SecurityError` from the getter itself when the site's storage is blocked, and `boot()` is awaited
  // here with nothing above it to catch. A migration that can't run is worth skipping — the server's
  // own template is what the page actually needs — but a throw here takes the rest of `boot()` with
  // it, and the first thing after it is the read that puts the queue on the screen.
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
        // A key this page can't reach is a key this page is finished with.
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
  // Only now. The idle watch asks its first question the instant it starts, and a save it found
  // would attach mid-adoption and have the two overwrite each other's list.
  save.startJobWatch();
  save.resumeSave();
  // Last, and only after the adoption above has settled: a fetch paints cards onto the grid the
  // adoption just drew, so following it first would have it answering about clips that aren't on the
  // page yet — and the adoption's own sweep would have asked the server for work the fetch is doing.
  fetchFlow.resumeAdd();
}

// A tab that has been in the background has been throttled, so its bar is showing whatever it read
// before it was hidden. Coming to the front is the moment the user wants to know where the job
// actually got to, so it asks straight away instead of waiting for the tab's own timer.
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") save.refreshJobWatches();
});
