// The wiring: the page's controls, and the two long-running jobs they start.
//
// The two jobs themselves live in app/fetch-flow.js and app/save-flow.js. What's left here is the
// page: the controls both flows share, the queue's link to the server, the settings drawer, and
// the moment-to-moment question of who currently owns the list.
//
// Both flows are built by a factory and handed the page's controls as collaborators, the same way
// app/queue.js's write scheduler does. That's what lets either half be driven from a test with
// no DOM, and it keeps the page's own state (the tab bridge, the buttons, the links box) in one place
// instead of duplicated across both flows.
//
// What they are *not* handed is a callback per control. The handful of page-wide flags everything
// keys off — a fetch running, a save running — live in one observable (`lib/store.js`) that each flow
// writes and this file watches. The subscriber below is the only thing that turns those flags into
// buttons, so a flow never has to know what a control is, and the two flows no longer need to reach
// each other at all.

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

// The page's controls, found once by the renderer. `createRenderer` owns the element handles, the row
// map, the two page counters and the filter — all of which used to be module state that importing the
// file created. It's handed `state` rather than a clip list because the lists are replaced wholesale
// (a re-read, a clear), and a renderer holding a snapshot of them would be drawing last week's
// queue.
const renderer = createRenderer({ state });

const {
  elements,
  render,
  setStatus,
  setProgress,
  setBusy,
  setFetching,
  setLinkWalking,
  setClipSize,
  setClipUrl,
  setLinksWaiting,
  setCapNotice,
  setSaveButtonMode,
  setSaveState,
  setLookupButtonMode,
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

const { linksBox, addButton, downloadButton, clearTextButton, cancelLookupButton, selectAll, templateEditButton } = elements;

// The drawer's own elements. They're not the renderer's: nothing in ui/render.js draws inside the
// dialog, and a renderer that held handles to both was a renderer with two jobs.
const settingsDrawer = createSettingsDrawer({
  drawer: document.getElementById("settings-drawer"),
  backdrop: document.getElementById("drawer-backdrop"),
  closeButton: document.getElementById("drawer-close"),
  // Whichever of the two was pressed is where the focus goes on the way out.
  openers: [document.getElementById("settings-button"), templateEditButton],
});

/**
 * The clips a save would take: the ones on the queue the user has left ticked.
 *
 * This is the list `startSave` sends, and the count the summary and the button show, so all three
 * agree on what "Download" means. A clip that has been saved isn't in it, because a saved clip isn't
 * on the queue any more — getting one back is "Download again" on the done list, which puts it here.
 */
const selectedClips = () => state.clips.filter((clip) => clip.selected !== false);

/** The clips a batch has tried and couldn't write — the ones the bulk bar and the finished card act on. */
const failedClips = () => state.clips.filter((clip) => clip.failed === true);

// ---- The page's flags ----
//
// Two booleans decide almost everything the controls do. They live here, in one observable, because
// each has exactly one writer (a flow) and several readers (the sync helpers below, the write
// scheduler, the leave prompt) — and the alternative was a getter and a re-sync callback threaded
// through both factories, which is how the two flows ended up needing each other at construction.
//
// `busy` is deliberately *not* stored. It's the same question as "is a save holding the list frozen",
// and a flag that's always derivable from another is a flag that eventually disagrees with it.
//
// There's no flag for the size pass. Nothing decides anything on it: the list stays live under it and
// the size pump reads the flow's own count rather than a flag. The link walk *does* get one
// (`linkWalking`) — unlike the size pass, it locks the add side of the page while it runs.
const store = createStore({
  fetching: false,
  saving: false,
  linkWalking: false,
});

// ---- The queue and the draft, as the server holds them ----
//
// Both live on the server, one per instance (see ../../../src/queue/store.js and
// ../../../src/routes/draft.js). That's what makes a reload, a duplicated tab, and a tab opened hours
// later all draw the same queue and show the same typed text without anything being copied between
// them — and it's what lets the page be a renderer of server state rather than the one place either
// can be lost.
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
  // A sibling emptied the queue. Two things, in this order: stop drawing the jobs this tab was
  // following, then empty the grid the clear just took away.
  //
  // The grid is emptied rather than re-read. `adoptStoredQueue` deliberately declines to replace a
  // queue while a fetch owns it, and a tab mid-read is exactly the tab whose clips a clear removes —
  // so re-reading left a thousand deleted clips on the screen of the tab that was fetching them. A
  // clear is the one queue change whose answer is already known.
  onQueueCleared: () => {
    fetchFlow.onQueueCleared();
    emptyQueueInView();
  },
  // A sibling changed the links box. Whether this tab adopts is the draft sync's call, not this one's:
  // a box the user is typing in is not overwritten, however the change arrived.
  onDraft: () => draft.adopt(),
  // A sibling changed the filename template. Unlike the links box there's nothing to protect here: the
  // drawer is a renderer of the server's settings and has no half-finished edit of its own, so this
  // tab just re-reads and repaints.
  onFilename: () => void filenameSettings.adopt(),
});

// When the writes happen, and what happens when the server refuses one, lives in app/queue.js
// beside the writes it drives. It takes its collaborators here, which is the only place the page's own
// state (the tab bridge, the status line, whether a save owns the list) is visible to it.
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
function reportWriteFailure(message) {
  setStatus(message);
  reportProblem("writes", message);
}

// The links box's text, same arrangement: the debounce, the byte cap and the rule about not
// overwriting a box the user is in all live in app/draft.js, and this is where the box itself is.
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
// (ui/filename-panel.js) is handed this sync at boot and repaints whenever `onChanged` fires — which
// is boot, a sibling tab's change, or a write the server sent back.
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

// Painted once from the defaults before anything is read. The markup is already in the default state,
// so this costs nothing visible; what it buys is that the section is wired to the sync — and so
// `setFilenameLock` has something to repaint — from the first frame rather than from whenever the
// first `GET` lands.
initFilenamePanel(filenameSettings);

// The renderer reports *what changed*; this decides which operation that is. Only three of the
// renderer's changes are the page's to persist: a tick, a removal, and a clip added by a paste.
// Everything else it reports (a re-render, a filter, a re-read) is the page reacting to the server,
// and sending anything back for those is how a stale tab used to overwrite a newer one.
onQueueChange((kind, changed) => {
  if (kind === "selection") grid.persistSelection(changed ?? []);
  else if (kind === "remove") grid.removeClip(changed);
});

/**
 * Draws the server's two lists over the page.
 *
 * Skipped while this tab is mid-fetch or mid-save: those own the queue, and replacing it underneath
 * them would throw away work in progress. The check is repeated after the request for the same
 * reason — a fetch can start while we're waiting for the answer.
 *
 * Sizes and links are filled in behind the queue exactly as after a fetch this page started, because
 * they're the same situation: cards that may still be missing a size or a disguised clip's link. Only
 * the queue is asked about — a saved clip's size is already final, and re-probing one would be paying
 * a CDN round trip for a number the done list is already showing.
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
  // which cards have no size, and a page that has just read the queue back is in no position to say.
  fetchFlow.probeAllSizes();
  fetchFlow.resolveMissingLinks();
}

/**
 * Lays the server's cards over both lists, keeping the clip objects the page already has.
 *
 * The merge itself lives in app/queue.js beside the queue's other rules; this is the page's half,
 * which is only about deciding *when* the queue may be replaced.
 */
function adoptStoredLists(lists) {
  const merged = mergeStoredLists(state.clips, state.done, lists);
  state.clips = merged.clips;
  state.done = merged.done;
}

// ---- The two flows ----
//
// Everything "Add to queue" starts (the metadata pass, the size pump, and following a profile scrape
// and a link walk) is in app/fetch-flow.js; everything "Download" starts (a batch, its progress bar,
// and the idle watch that notices another tab's batch) is in app/save-flow.js.
//
// They no longer need each other. A fetch used to be handed `saveOwnsGrid` and a save `isFetching`,
// and because each was built from the other's name they had to be wired with lazy arrows that were
// only safe to call later. Now each publishes its own flag and reads the other's from the store, so
// they're built in either order and nothing is deferred.
//
// The render controls go across as one `ui` object rather than a dozen loose arguments: they're all
// exports of ../ui/render.js, they always travel together, and bundling them is what keeps each
// factory's signature a handful of named collaborators instead of a wall.
const ui = {
  setStatus,
  setProgress,
  setClipSize,
  setClipUrl,
  setLinksWaiting,
  setSaveButtonMode,
  setSaveState,
  render,
  resetPage,
  revealGrid,
};

const fetchFlow = createFetchFlow({
  store,
  grid,
  ui,
  linksBox,
  storage: sessionStorage,
});

// A refused clip is left alone for a day, so the row's "ask again" is the only way to say "now".
// Registered after the flow exists because the renderer owns the button and the flow owns the walk.
onLinkAskAgain((clip) => fetchFlow.askAgainLink(clip));

const save = createSaveFlow({
  store,
  grid,
  ui,
  selectedClips,
  adoptStoredQueue,
  missingLinks: fetchFlow.missingLinks,
  probeAllSizes: fetchFlow.probeAllSizes,
});

// A failed clip stays in the queue, so the row's "try again" is a batch that takes just that clip —
// the same thing "Retry N failed" does for the whole set. Registered after the save flow exists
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
store.subscribe(({ fetching, saving, linkWalking }) => {
  setBusy(saving);
  // A lookup locks nothing in the rows — the cards it brings in are the point — but it does lock the
  // bar: starting a batch over a queue that's still being written is a batch over the wrong clips.
  setFetching(fetching);
  // A link walk is the other job that locks the bar, and it's the one that locks the add side too:
  // typing, clearing or queueing links while clips' links are still landing aims the next fetch at a
  // grid that isn't finished being written.
  setLinkWalking(linkWalking);
  // Only a save locks the file-name section, because only a save reads the name while it runs: a batch
  // builds every file name up front, so changing it mid-download would leave the files on disk with
  // names the drawer no longer shows. A link walk doesn't read the name at all.
  setFilenameLock(saving);
  syncFetchButton();
});

/**
 * The add button, and the bar's "Cancel lookup".
 *
 * The add button is never the cancel control any more: the bar owns cancelling, because the bar is
 * where the count the job is changing is shown, and the box it used to sit beside is collapsed while a
 * job runs. So the button is simply disabled while anything is in flight or there's nothing typed.
 */
function syncFetchButton() {
  const running = store.get("fetching") || store.get("saving");
  // A link walk gets the whole add side frozen, which a lookup deliberately doesn't: a lookup is
  // *adding* clips and the box is where the next paste goes, but a walk is filling in links on clips
  // already there, and a paste or a clear aimed at that half-written grid is the one thing it can't
  // use. The box is frozen rather than merely greyed so a caret can't land in it mid-walk.
  const walking = store.get("linkWalking");
  addButton.disabled = running || walking || linksBox.value.trim() === "";
  clearTextButton.disabled = running || walking;
  linksBox.disabled = walking;
  // A disabled control is a mystery when the screen never states the reason, and the walk's lock is
  // the one the user didn't ask for — they clicked nothing, the page just reopened onto a job. So the
  // add side says what's holding it, in the same words the bar's own buttons use.
  const why = walking ? "Clip links are still being looked up" : "";
  for (const control of [linksBox, clearTextButton, addButton]) {
    if (why && control.disabled) {
      control.setAttribute("title", why);
      control.setAttribute("aria-description", why);
    } else {
      control.removeAttribute("title");
      control.removeAttribute("aria-description");
    }
  }
  // The bar's cancel control covers a walk as well as a lookup, and it's the bar's only control while
  // either runs — Download is taken out of the bar by the renderer for exactly that reason.
  setLookupButtonMode(store.get("fetching") || walking ? "cancel" : "idle");
}

/**
 * Empties the links box, and the server's copy of it.
 *
 * The write is immediate rather than debounced: a clear that waited 400 ms would leave a window in
 * which a reload refilled the box, and a box the user has just emptied refilling itself reads as the
 * button having failed. Setting `value` doesn't fire `input`, so nothing else would have noticed.
 *
 * This is the only button that touches the draft. "Add to queue" deliberately leaves the box alone, so
 * a paste can be re-fetched after a filter or a partial download.
 */
function onClearTextClicked() {
  void draft.setText("");
  // The box grew to fit the links that were just cleared; without this it stays at that height.
  autoGrowLinks();
  setStatus("Cleared the links box.");
  syncFetchButton();
}

/** Empties the queue and the record of what this server has saved, leaving the links box untouched. */
// True while a clear is in flight. The handler waits on the server, so without this a second click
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
 * The queue only. "Done this session" is the record of what this server actually wrote to disk, and
 * emptying the queue throws away work in progress, not the history of work that finished — so the
 * record outlives the list it came from, and "Download again" still works afterwards. The files stay
 * on disk either way; this forgets the queue, not the downloads. The links box is left alone too —
 * that's "Clear text".
 */
function emptyQueueInView() {
  state.clips = [];
  // Any operation still owed belongs to clips that are about to be gone; sending it after the clear
  // would put them back on the server's queue.
  grid.stopPending();
  // Which is also what makes "your queue isn't saved yet" false: the writes it was complaining about
  // have been dropped rather than left waiting. A re-read used to clear this banner for a sibling;
  // a clear is the one case where the answer is already known.
  resolveProblem("writes");
  // A filter that was matching 900 clips matches nothing now, and a page 40 of a list that no longer
  // exists is a blank screen rather than the "your queue is empty" card.
  resetFilter();
  resetPage();
  render();
}

async function doClearQueue() {
  // Stop anything in flight first: a running probe would otherwise keep writing sizes into
  // clip objects that are no longer displayed. A scrape this page only joined is left running —
  // it belongs to the tab that asked for it. Publishing the flags is what hands the page back.
  //
  // `onQueueCleared` rather than `stopEverything`: the queue is going, so a snapshot that lands a
  // moment later must not be drawn. It's the same call a sibling tab makes when it hears about the
  // clear, which is what keeps the two tabs' behaviour identical.
  fetchFlow.onQueueCleared();
  emptyQueueInView();
  // The queue is the browser's, not this tab's, so clearing it clears it for every tab — which
  // is what the button says it does. The announcement is what makes the others empty themselves
  // immediately rather than on their next load.
  //
  // "queue-cleared" rather than the ordinary "queue" announcement, because a sibling can't answer a
  // clear by re-reading: a tab following a profile read deliberately declines to adopt a queue while
  // the read is going, so it would ignore the message and then draw the clips its own next snapshot
  // hands it. A clear is the one queue change a tab has to *act* on, and this is the only way a tab
  // that didn't press the button learns that the grid its read was writing into is gone.
  //
  // Wait for the server to confirm the grid is empty before telling the other tabs. Announcing first
  // would have a sibling empty a queue the server hasn't cleared yet, and if the clear fails outright
  // the others must not be told about a clear that didn't happen.
  const cleared = await clearStoredQueue();
  if (cleared) tabBridge.announceQueueCleared();
  setStatus(cleared ? "Cleared your queue." : "Couldn't clear your queue — the server didn't confirm it.");
}

/**
 * What the done list's two buttons do.
 *
 * "Download again" is an `add`: it copies the clip back onto the queue, so the next Download press
 * takes it with whatever else is waiting, and leaves the row on the list — the row is the record of a
 * save that already happened, and asking for another copy doesn't undo it. There's no separate retry
 * path because there was never a separate retry list. "remove" takes just that row out of the record —
 * the file stays on disk, and any other row the same clip holds stays too, because the user deleted the
 * row they were looking at, not every copy of the clip.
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
 * same order "Clear queue" uses. The scheduler announces the change to the other tabs as it lands, so
 * they empty their records too rather than on their next load.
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
 * "Retry N failed" is pressing Download over the failed clips, which is what the app has always meant
 * by retry: a failed clip never left the queue, so a batch that takes exactly those clips is the
 * whole of it. There's no separate endpoint because there's no separate list.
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

addButton.onclick = fetchFlow.onFetchClicked;
downloadButton.onclick = save.onSaveClicked;
cancelLookupButton.onclick = () => fetchFlow.stopFetch();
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
 * and it doesn't scroll vertically, so `rows` lines is exactly how tall it is. Setting
 * `style.height` from `scrollHeight` instead measured the same height to within two pixels, but only
 * once this script had run — so every refresh resized the box once the saved draft had been read back,
 * and everything under it moved with it. `rows` is a number the server can compute from the draft text
 * without measuring anything, which is what lets the first paint be the right height (see
 * src/http/boot-state.js).
 */
function autoGrowLinks() {
  const rows = linkRows(linksBox.value);
  if (linksBox.rows !== rows) linksBox.rows = rows;
}

linksBox.addEventListener("input", () => {
  autoGrowLinks();
  syncFetchButton();
  // Typed or pasted text is remembered on the server as it goes (debounced), so a reload — or a
  // second tab, or a second browser — finds the same draft. Only "Clear text" empties it, because
  // "Add to queue" deliberately leaves the box alone.
  draft.typed();
});

// ---- Leaving the page ----
//
// Everything long-running is a job on the server's clock now — the save, the profile read, the
// pasted-link lookup, the link walk and the size pass — so leaving the page doesn't stop any of them.
// It only detaches this page, and the next load picks them up again (see `resumeRunningJobs` below).
// Cancelling them here would undo the whole point of that: a tab that merely joined another tab's job
// must not stop it by closing.
//
// So there is no "are you sure?" prompt any more, and there was a moment in this app's history where
// one was right. It stopped being right the last time work moved to the server: every job outlives the
// tab, the list is the server's, and a refresh loses nothing — so the prompt was a click to warn about
// a loss that had stopped happening. What's left to do on the way out is flush the writes that haven't
// reached the server and stop the polls.

window.addEventListener("pagehide", (event) => {
  // Only when the page is really going away (a refresh, a close, a navigation) — not when it's
  // merely frozen for the back/forward cache, where it may come straight back with its jobs intact.
  if (event.persisted) return;
  // A change that hasn't reached the server yet is a change that's about to be lost. This is the one
  // moment where waiting is worth less than the round trip it costs, so anything still owed goes out
  // now rather than being cancelled with the page — including a write that gave up retrying, which
  // keeps its place in the queue precisely so this is the last chance it gets.
  // `keepalive` is what lets the request outlive the page at all — without it the browser is free
  // to drop the write the instant it starts unloading, which meant a refresh routinely lost the
  // last half-second of work. It's size-gated inside the client, because the browser *fails* (not
  // downgrades) a keepalive request over its 64 KiB budget. An operation is a handful of clips, so
  // it nearly always fits — which is another reason the page doesn't send grids.
  grid.flushOnLeave();
  // The same for the links box: the debounce means the last few seconds of typing may not have gone
  // out yet, and a reload is exactly the thing a draft exists to survive. Size-gated inside the
  // helper, because the browser *fails* (not downgrades) a keepalive request over its 64 KiB budget.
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
 * rather than waiting for a tick that may not come for minutes, and re-reads the list the same way a
 * sibling's announcement does.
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
  // Same question for the filename template, and no reason to hesitate: the drawer has no half-finished
  // edit of its own, so this tab just re-reads and repaints.
  void filenameSettings.adopt();
  save.refreshJobWatches();
});

// ---- Boot ----

// The box comes back with whatever was typed into it last, because pasted links are the user's own
// text and nothing on the server can be re-derived from them. The queue is the other thing that comes
// back, and it comes back from the server: `resumeRunningJobs` below draws a batch's own clip list
// when a save is in flight, and the queue and done list otherwise.
//
// The draft is awaited, and asked for *before* the Add button is enabled. A box that paints itself
// a moment after the page has decided it's empty is an Add button that's disabled over text the user
// can see — and the reverse, a button live a frame before the text arrives, is the same bug wearing a
// different face. One order, and it's the one where the button is never wrong about the box.
boot();

async function boot() {
  await draft.adopt();
  await loadFilenameSettings();
  autoGrowLinks();
  // The store's subscriber already ran once at boot and synced everything, but it did so before the
  // remembered draft was put back in the box — and the Add button's disabled state depends on the box
  // being empty. So this one is asked again, now that it isn't.
  syncFetchButton();
  // The queue is read *before* the first render, not after it.
  //
  // Rendering first and adopting second drew the page twice: an empty queue first — which clears the
  // summary line, empties the Download label and raises the "your queue is empty" panel — and the real
  // queue a moment later. Every element the first of those two got wrong is an element that visibly
  // moved, and the server had already told the browser the right answer in the HTML it sent (see
  // src/http/boot-state.js), so the page was painting over a correct first paint with a wrong one.
  //
  // `adoptStoredQueue` renders when it succeeds, and `render()` below still runs when it doesn't — a
  // queue the server won't answer for is an empty queue, which is what the markup already shows.
  await adoptStoredQueue();
  render();
  resumeRunningJobs();
}

/**
 * Reads the filename template from the server, and carries it over from `localStorage` if that's the
 * only place it exists.
 *
 * The read has to come first: the migration's one question is "does the server already hold a
 * template?", and only the read can answer it. The migration then runs before the first paint of the
 * drawer matters — it repaints through the sync either way — and it is awaited so a page that started
 * a download a second after loading names its files with the template the user had already chosen
 * rather than with the defaults.
 *
 * A server we can't reach is not an error worth a message: the drawer is already showing the defaults,
 * and the settings line will say so if the user goes on to change something.
 */
async function loadFilenameSettings() {
  await filenameSettings.adopt();
  await filenameSettings.migrate({
    read: () => localStorage.getItem(LEGACY_STORAGE_KEY),
    remove: () => localStorage.removeItem(LEGACY_STORAGE_KEY),
  });
  setFilenameTemplate(templateExample());
}

/**
 * Picks up whatever the server is still doing, and what it was asked to remember.
 *
 * A save and a profile scrape both run on the server's clock (see src/jobs/job-store.js), so a
 * reload doesn't stop them — it only detaches this page. Without this, refreshing mid-save left the
 * page idle while clips quietly landed in the downloads folder, with no way to tell whether the save
 * had finished, failed, or been thrown away with the tab; and a profile read that had collected four
 * hundred clips started again from nothing.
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
  fetchFlow.resumeScrape();
  // A paste that was being scraped when this tab went away is a paste whose clips are already on the
  // server's list; this is how the page learns the lookup finished, and what it found while it was
  // away. Before the walk, because a lookup's cards are ones the walk may then need links for.
  fetchFlow.resumeLookup();
  // Last, and only after the adoption above has settled: a walk paints urls onto the cards the
  // adoption just drew, so following it first would have it answering about clips that aren't on the
  // page yet.
  fetchFlow.resumeLinks();
}

// A tab that has been in the background has been throttled, so its bar is showing whatever it read
// before it was hidden. Coming to the front is the moment the user wants to know where the job
// actually got to, so it asks straight away instead of waiting for the tab's own timer.
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") save.refreshJobWatches();
});
