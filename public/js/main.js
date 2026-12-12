// The wiring: three buttons, and the two long-running jobs they start.
//
// The two jobs themselves live in app/fetch-flow.js and app/save-flow.js. What's left here is the
// page: the controls both flows share, the collection's link to the server, and the moment-to-moment
// question of who currently owns the grid.
//
// Both flows are built by a factory and handed the page's controls as collaborators, the same way
// app/collection.js's write scheduler does. That's what lets either half be driven from a test with
// no DOM, and it keeps the page's own state (the tab bridge, the buttons, the links box) in one place
// instead of duplicated across both flows.
//
// What they are *not* handed is a callback per control. The handful of page-wide flags everything
// keys off — a fetch running, a save running, sizes still probing — live in one observable
// (`lib/store.js`) that each flow writes and this file watches. The
// subscriber below is the only thing that turns those flags into buttons, so a flow never has to know
// what a control is, and the two flows no longer need to reach each other at all.

import { state } from "./app/state.js";
import { createStore } from "./lib/store.js";
import { createDraftSync } from "./app/draft.js";
import { createFilenameSettingsSync, LEGACY_STORAGE_KEY } from "./app/filename-settings.js";
import { loadCollection, clearStoredCollection, createCollectionSync, mergeStoredLists } from "./app/collection.js";
import { createFetchFlow } from "./app/fetch-flow.js";
import { createSaveFlow } from "./app/save-flow.js";
import { createTabBridge } from "./lib/tab-bridge.js";
import { createRenderer } from "./ui/render.js";
import { initFilenamePanel, setFilenameLock } from "./ui/filename-panel.js";

// The page's controls, found once here. `createRenderer` owns the element handles, the card map, the
// current page and the filter — all of which used to be module state that importing the file created.
// It's handed `state` rather than a clip list because the grid is replaced wholesale (a re-read, a
// clear), and a renderer holding a snapshot of it would be drawing last week's collection.
const renderer = createRenderer({ state });

const {
  elements,
  render,
  setStatus,
  setProgress,
  setBusy,
  setClipSize,
  setClipUrl,
  setLinksWaiting,
  setCapNotice,
  setSaveButtonMode,
  setAllSelected,
  setFetchButtonMode,
  resetPage,
  resetFilter,
  revealGrid,
  onCollectionChange,
  onLinkAskAgain,
  onDoneAction,
} = renderer;

const { linksBox, fetchButton, saveButton, clearButton, clearCollectionButton, selectAll } = elements;

/**
 * The clips a save would take: the ones on the queue the user has left ticked.
 *
 * This is the list `startSave` sends, and the count the summary and the button show, so all three
 * agree on what "Download" means. A clip that has been saved isn't in it, because a saved clip isn't
 * on the queue any more — getting one back is "Download again" on the done list, which puts it here.
 */
const selectedClips = () => state.clips.filter((clip) => clip.selected !== false);

// ---- The page's flags ----
//
// Four booleans decide almost everything the controls do. They live here, in one observable, because
// each has exactly one writer (a flow) and several readers (the sync helpers below, the write
// scheduler, the leave prompt) — and the alternative was a getter and a re-sync callback threaded
// through both factories, which is how the two flows ended up needing each other at construction.
//
// `busy` is deliberately *not* stored. It's the same question as "is a save holding the grid
// frozen", and a flag that's always derivable from another is a flag that eventually disagrees with
// it. It used to be `linksFrozen || saving`, which was two flags for one fact: the link pass froze the
// grid only because it died with the tab, and now that the walk runs on the server's clock the cards
// stay live under it.
//
// There's no flag for the walk either. Nothing decides anything on it: the leave prompt stays quiet
// about work that outlives the tab, the clear buttons ignore a walk that writes nothing the grid
// doesn't already hold, and the size pump reads the flow's own count rather than a flag.
const store = createStore({
  fetching: false,
  saving: false,
});

// ---- The queue and the draft, as the server holds them ----
//
// Both live on the server, one per instance (see ../../../src/collection/store.js and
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
  onCollection: () => adoptStoredCollection(),
  // A sibling changed the links box. Whether this tab adopts is the draft sync's call, not this one's:
  // a box the user is typing in is not overwritten, however the change arrived.
  onDraft: () => draft.adopt(),
  // A sibling changed the filename template. Unlike the links box there's nothing to protect here:
  // the panel is a renderer of the server's settings and has no half-finished edit of its own, so
  // this tab just re-reads and repaints.
  onFilename: () => void filenameSettings.adopt(),
});

// When the writes happen, and what happens when the server refuses one, lives in app/collection.js
// beside the writes it drives. It takes its collaborators here, which is the only place the page's own
// state (the tab bridge, the status line, whether a save owns the grid) is visible to it.
const grid = createCollectionSync({
  announce: () => tabBridge.announceCollection(),
  setStatus,
  setCapNotice,
  isLocked: () => store.get("saving"),
});

// The links box's text, same arrangement: the debounce, the byte cap and the rule about not
// overwriting a box the user is in all live in app/draft.js, and this is where the box itself is.
const draft = createDraftSync({
  box: linksBox,
  announce: () => tabBridge.announceDraft(),
  // Replacing the box's text from the server changes whether there's anything to fetch.
  onChanged: () => {
    autoGrowLinks();
    syncFetchButton();
  },
  setStatus,
});

// The filename template, same arrangement: the read, the debounced write, and the rule about putting
// the panel back when the server refuses all live in app/filename-settings.js. The panel itself
// (ui/filename-panel.js) is handed this sync at boot and repaints whenever `onChanged` fires — which
// is boot, a sibling tab's change, or a write the server sent back.
const filenameSettings = createFilenameSettingsSync({
  announce: () => tabBridge.announceFilename(),
  onChanged: () => initFilenamePanel(filenameSettings),
  setStatus,
});

// Painted once from the defaults before anything is read. The markup is already in the default state,
// so this costs nothing visible; what it buys is that the panel is wired to the sync — and so
// `setFilenameLock` has something to repaint — from the first frame rather than from whenever the
// first `GET` lands.
initFilenamePanel(filenameSettings);

// The renderer reports *what changed*; this decides which operation that is. Only three of the
// renderer's changes are the page's to persist: a tick, a removal, and a clip added by a paste.
// Everything else it reports (a re-render, a filter, a re-read) is the page reacting to the server,
// and sending anything back for those is how a stale tab used to overwrite a newer one.
onCollectionChange((kind, changed) => {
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
async function adoptStoredCollection() {
  if (store.get("saving") || store.get("fetching")) return;
  const lists = await loadCollection();
  if (!lists || store.get("saving") || store.get("fetching")) return;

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
 * The merge itself lives in app/collection.js beside the queue's other rules; this is the page's half,
 * which is only about deciding *when* the queue may be replaced.
 */
function adoptStoredLists(lists) {
  const merged = mergeStoredLists(state.clips, state.done, lists);
  state.clips = merged.clips;
  state.done = merged.done;
}

// ---- The two flows ----
//
// Everything "Fetch clips" starts (the metadata pass, the size pump, and following a profile scrape
// and a link walk) is in app/fetch-flow.js; everything "Download" starts (a batch, its progress bar,
// and the idle watch that notices another tab's batch) is in app/save-flow.js.
//
// They no longer need each other. A fetch used to be handed `saveOwnsGrid` and a save `isFetching`,
// and because each was built from the other's name they had to be wired with lazy arrows that were
// only safe to call later. Now each publishes its own flag and reads the other's from the store, so
// they're built in either order and nothing is deferred.
//
// The render controls go across as one `ui` object rather than eight loose arguments: they're all
// exports of ../ui/render.js, they always travel together, and bundling them is what keeps each
// factory's signature a handful of named collaborators instead of a wall.
const ui = {
  setStatus,
  setProgress,
  setClipSize,
  setClipUrl,
  setLinksWaiting,
  setSaveButtonMode,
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

// A refused clip is left alone for a day, so the card's "ask again" is the only way to say "now".
// Registered after the flow exists because the renderer owns the button and the flow owns the walk.
onLinkAskAgain((clip) => fetchFlow.askAgainLink(clip));

const save = createSaveFlow({
  store,
  grid,
  ui,
  selectedClips,
  adoptStoredCollection,
  missingLinks: fetchFlow.missingLinks,
  probeAllSizes: fetchFlow.probeAllSizes,
});

/**
 * The one place the flags become controls.
 *
 * Every control that depends on what's running is re-synced here, from the snapshot the store just
 * handed over — so a flow finishing a step ends by publishing its flags and gets all of this for
 * free, in one place, in the same order. `setBusy` is derived rather than stored: only a save freezes
 * the grid, because only a save is writing into clips the user is looking at.
 */
store.subscribe(({ saving }) => {
  setBusy(saving);
  syncClearButton();
  // Only a save locks the filename panel, because only a save reads the name while it runs: a batch
  // builds every file name up front, so changing it mid-download would leave the files on disk with
  // names the panel no longer shows. A link walk doesn't read the name at all.
  setFilenameLock(saving);
  syncFetchButton();
});

/**
 * Clearing is dead weight while anything is in flight, and so is the links box: pasting or
 * editing links during a fetch or a save only invites a mismatch between what the box says and
 * what's actually running. Both clear buttons and the box share the same
 * "anything in flight" test, so they're kept in step here and every caller gets all three free.
 *
 * "In flight" means a profile read, the metadata pass, or a save — the first two outlive the click
 * that started them, so anything narrower lets the buttons unlock while work is still writing into
 * clips that are about to be thrown away. A link walk is not in the list: it runs on the server's
 * clock, writes nothing the grid doesn't already hold, and clearing the collection stops it.
 */
function syncClearButton() {
  const running = store.get("fetching") || store.get("saving");
  clearButton.disabled = running;
  clearCollectionButton.disabled = running;
  linksBox.disabled = running;
}

/**
 * Disabled while a download is running (so you can't start a fetch mid-save) or when there's
 * nothing to fetch. While a fetch is in flight *and* no save owns the page, it's the "Cancel"
 * control instead.
 */
function syncFetchButton() {
  // A save owns the page's Cancel button, so while one runs this button is never the cancel control —
  // even when a link walk or a scrape is still in flight behind it. Showing "Cancel" here and then
  // disabling it (below) gave the page two red Cancel buttons, one of which did nothing.
  const saving = store.get("saving");
  const running = !saving && store.get("fetching");
  // `setFetchButtonMode` re-enables the button, so the disabled state has to be applied after it.
  setFetchButtonMode(running ? "cancel" : "fetch");
  fetchButton.disabled = saving || (!running && linksBox.value.trim() === "");
}

/**
 * Empties the links box, and the server's copy of it.
 *
 * The write is immediate rather than debounced: a clear that waited 400 ms would leave a window in
 * which a reload refilled the box, and a box the user has just emptied refilling itself reads as the
 * button having failed. Setting `value` doesn't fire `input`, so nothing else would have noticed.
 *
 * This is the only button that touches the draft. "Fetch clips" deliberately leaves the box alone, so
 * a paste can be re-fetched after a filter or a partial download.
 */
function onClearTextClicked() {
  void draft.setText("");
  // The box grew to fit the links that were just cleared; without this it stays at that height.
  autoGrowLinks();
  setStatus("Cleared the links box.");
  syncFetchButton();
}

/** Empties the collection only, leaving the links box untouched. */
// True while a clear is in flight. The handler now waits on the server, so without this a second
// click during that gap would fire a second DELETE and announce a clear the first one hasn't settled.
let clearInFlight = false;

async function onClearCollectionClicked() {
  if (clearInFlight) return;
  clearInFlight = true;
  try {
    await doClearCollection();
  } finally {
    clearInFlight = false;
  }
}

async function doClearCollection() {
  // Stop anything in flight first: a running probe would otherwise keep writing sizes into
  // clip objects that are no longer displayed. A scrape this page only joined is left running —
  // it belongs to the tab that asked for it. Publishing the flags is what hands the page back.
  fetchFlow.stopEverything();
  // Both lists, because "Clear collection" says collection and means the whole thing: the queue the
  // user is working on *and* the record of what this server has saved. The files stay on disk either
  // way — this forgets the list, not the downloads. The links box is left alone; that's "Clear text".
  state.clips = [];
  state.done = [];
  // Any operation still owed belongs to clips that are about to be gone; sending it after the clear
  // would put them back on the server's queue.
  grid.stopPending();
  // The collection is the browser's, not this tab's, so clearing it clears it for every tab — which
  // is what the button says it does. The announcement is what makes the others empty themselves
  // immediately rather than on their next load.
  //
  // Wait for the server to confirm both lists are empty before telling the other tabs. Announcing
  // first would have a sibling re-read a queue the server hasn't cleared yet and repopulate it; and
  // if the clear fails outright, the others must not be told about a clear that didn't happen.
  const cleared = await clearStoredCollection();
  if (cleared) tabBridge.announceCollection();
  resetFilter();
  resetPage();
  render();
  setStatus(cleared ? "Cleared your collection." : "Couldn't clear your collection — the server didn't confirm it.");
}

/**
 * What the done list's two buttons do.
 *
 * "Download again" is a `requeue`: the clip leaves the done list and joins the queue, so the next
 * Download press takes it with whatever else is waiting. There's no separate retry path because there
 * was never a separate retry list. "remove" takes the clip out of both lists — the file stays on disk,
 * and a clip the user has deleted from the list is not this server's to keep counting against the cap.
 *
 * Both go through the write scheduler rather than fetching directly, so they're ordered against the
 * adds and removes already owed: a requeue followed by a remove has to reach the server that way
 * round, or the clip the user just took off the list comes back.
 */
onDoneAction((kind, clip) => {
  if (kind === "requeue") grid.requeueClip(clip);
  else if (kind === "remove") grid.removeClip(clip);
  else return;
  // The write is awaited before the page re-reads, and the scheduler announces the change to the
  // other tabs as it lands (see `drain` in app/collection.js). Adopting first would read back the
  // lists as they were a moment ago and paint the clip the user just took off the list straight back
  // onto it.
  void grid.flushPending().then(() => adoptStoredCollection());
});

// ---- Page setup ----

fetchButton.onclick = fetchFlow.onFetchClicked;
saveButton.onclick = save.onSaveClicked;
clearButton.onclick = onClearTextClicked;
clearCollectionButton.onclick = onClearCollectionClicked;
selectAll.onchange = () => setAllSelected(selectAll.checked);

/** The links box grows and shrinks to fit exactly what's typed or pasted — it never scrolls. */
function autoGrowLinks() {
  linksBox.style.height = "auto";
  linksBox.style.height = `${linksBox.scrollHeight}px`;
}

linksBox.addEventListener("input", () => {
  autoGrowLinks();
  syncFetchButton();
  // Typed or pasted text is remembered on the server as it goes (debounced), so a reload — or a
  // second tab, or a second browser — finds the same draft. Only "Clear text" empties it, because
  // Fetch deliberately leaves the box alone.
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
// tab, the grid is the server's, and a refresh loses nothing — so the prompt was a click to warn about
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
 * from the server while it sat there — another tab may have changed the grid, and a save may have
 * started, finished or been cancelled. The polls were throttled to nothing, so this asks them now
 * rather than waiting for a tick that may not come for minutes, and re-reads the grid the same way a
 * sibling's announcement does.
 *
 * It deliberately does *not* re-run the whole boot resume: a frozen page is still attached to its save,
 * and attaching a second watch to the same batch would give the page two progress bars counting the
 * same clips.
 */
window.addEventListener("pageshow", (event) => {
  if (!event.persisted) return;
  adoptStoredCollection();
  // Another tab may have changed the links box while this one sat frozen. Whether this tab adopts is
  // the draft sync's call — a box the user is standing in is not overwritten.
  void draft.adopt();
  // Same question for the filename template, and no reason to hesitate: the panel has no half-finished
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
// The draft is awaited, and asked for *before* the Fetch button is enabled. A box that paints itself
// a moment after the page has decided it's empty is a Fetch button that's disabled over text the user
// can see — and the reverse, a button live a frame before the text arrives, is the same bug wearing a
// different face. One order, and it's the one where the button is never wrong about the box.
boot();

async function boot() {
  await draft.adopt();
  await loadFilenameSettings();
  autoGrowLinks();
  // The store's subscriber already ran once at boot and synced everything, but it did so before the
  // remembered draft was put back in the box — and the Fetch button's disabled state depends on the
  // box being empty. So this one is asked again, now that it isn't.
  syncFetchButton();
  render();
  resumeRunningJobs();
}

/**
 * Reads the filename template from the server, and carries it over from `localStorage` if that's the
 * only place it exists.
 *
 * The read has to come first: the migration's one question is "does the server already hold a
 * template?", and only the read can answer it. The migration then runs before the first render of the
 * panel matters — it repaints through the sync either way — and it is awaited so a page that started a
 * download a second after loading names its files with the template the user had already chosen rather
 * than with the defaults.
 *
 * A server we can't reach is not an error worth a message: the panel is already showing the defaults,
 * and the settings line will say so if the user goes on to change something.
 */
async function loadFilenameSettings() {
  await filenameSettings.adopt();
  await filenameSettings.migrate({
    read: () => localStorage.getItem(LEGACY_STORAGE_KEY),
    remove: () => localStorage.removeItem(LEGACY_STORAGE_KEY),
  });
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
 * The stored queue is asked for *first*, and the job probes start only once it has landed. That order
 * is the whole reason they can coexist: a scrape adds clips to whatever queue is on the page, so a
 * page that probes first and adopts later would fill the queue with a profile's clips and then have
 * them overwritten by the stored one. Adopting first means a scrape's clips land *on top of* the
 * queue, which is what the user sees when they add a profile to a list they already had.
 *
 * A save is the exception and is left alone: a batch replaces the queue with its own work list,
 * because the tiles under a progress bar have to be the clips it's counting.
 */
async function resumeRunningJobs() {
  // Awaited rather than fired alongside the probes, for the reason above. It resolves even when the
  // server is unreachable — `loadCollection` swallows the failure — so a dead server costs a failed
  // request, not a page that never asks about its jobs.
  await adoptStoredCollection();
  // Only now. The idle watch asks its first question the instant it starts, and a save it found
  // would attach mid-adoption and have the two overwrite each other's grid.
  save.startJobWatch();
  save.resumeSave();
  fetchFlow.resumeScrape();
  // A paste that was being scraped when this tab went away is a paste whose clips are already on the
  // server's grid; this is how the page learns the lookup finished, and what it found while it was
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
