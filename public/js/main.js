// The wiring: three buttons, and the two long-running jobs they start.

import { state } from "./app/state.js";
import { parseLinks } from "./lib/links.js";
import { clipKey, profileNameFrom } from "@shared/medal-links.js";
import { fetchClipInfo } from "./app/metadata.js";
import { startDownload, watchRunningDownload, probeSizes, clipFromCard } from "./app/download.js";
import {
  loadCollection,
  saveCollection,
  patchCards,
  patchSelection,
  selectionUpdate,
  clearStoredCollection,
  cardForClip,
} from "./app/collection.js";
import { createProgress } from "./app/save-progress.js";
import { startProfileFetch, watchRunningProfile } from "./app/profile.js";
import { createScrapeClaim, ownsScrape } from "./lib/scrape-ownership.js";
import { createTabBridge } from "./lib/tab-bridge.js";
import { watchServerJobs } from "./lib/job-watch.js";
import { installLeaveWarning } from "./lib/leave-guard.js";
import { resolveClipUrls } from "./app/resolve.js";
import {
  elements,
  render,
  setStatus,
  setProgress,
  setBusy,
  setClipSize,
  setClipUrl,
  setLinksWaiting,
  setAllSelected,
  setSaveButtonMode,
  setFetchButtonMode,
  resetPage,
  resetFilter,
  onCollectionChange,
} from "./ui/render.js";
import { setFilenameLock } from "./ui/filename-panel.js";

const { linksBox, fetchButton, saveButton, clearButton, clearCollectionButton, selectAll } = elements;

/** Clips the user hasn't unticked. Unticking is the only way to leave a clip out of a save. */
const selectedClips = () => state.clips.filter((clip) => clip.selected !== false);

// ---- The collection, as the server holds it ----
//
// The grid lives on the server, keyed by a cookie that names this browser (see
// ../../../src/collection/store.js). That's what makes a reload, a duplicated tab, and a tab opened
// hours later all draw the same clips without anything being copied between them — and it's what lets
// the page be a renderer of server state rather than the one place a clip list can be lost.
//
// Three writes, matching the three things a person actually does: "this is the grid" (a debounced
// `PUT`), "this clip is ticked" (a `PATCH` carrying only the changed clips), and — only as the page is
// being torn down — "these few cards changed" (a `PATCH` carrying whole cards, small enough that the
// browser will still finish it). Ticking a box on a thousand-clip profile must not cost a
// thousand-card upload, and a refresh must not lose the last half-second of sizes.
//
// `BroadcastChannel` carries the announcement to this browser's other tabs, so a change lands
// instantly rather than on their next load. The server is still the source of truth — the channel only
// says "come and look" — so a tab that missed the message (or a second browser, which never hears it
// and has a grid of its own anyway) converges by asking.

const tabBridge = createTabBridge({
  // A sibling changed the grid. Re-read it rather than trying to apply their change here: two tabs
  // inventing the same merge is how the two of them drift apart.
  onCollection: () => adoptStoredCollection(),
});

// How long a structural change waits before going to the server. A profile scrape adds a page of clips
// at a time, and pushing each page would be a full-grid upload every few seconds; one push per quiet
// gap says the same thing.
const PUSH_DEBOUNCE_MS = 400;
// …but never longer than this. A link pass on a big profile streams for minutes, and a debounce alone
// would sit out the whole thing and persist nothing until it ended — so a reload mid-pass would lose
// every link paid for so far. This puts a floor under how much work a reload can cost.
const PUSH_MAX_WAIT_MS = 5_000;
// A write that failed is tried again a few times, then left alone. A server that's refusing the body
// (a collection over its cap) will keep refusing it, and hammering it doesn't help anybody.
const PUSH_MAX_ATTEMPTS = 3;

/** When the current run of changes started being deferred. 0 means nothing is waiting. */
let pendingSince = 0;

/** True while a stored grid is being painted, so painting it can't trigger a write of its own. */
let adopting = false;
let pushTimer = null;

function stopPush() {
  if (pushTimer === null) return;
  clearTimeout(pushTimer);
  pushTimer = null;
  pendingSince = 0;
}

/**
 * Queues a full-grid write.
 *
 * Refused while a save owns the grid: the tiles under a progress bar are the *batch's* work list, not
 * the user's working list, and writing that over their collection would quietly mark every clip in the
 * batch selected (a job's cards carry no selection — the batch *is* what they chose). The batch is
 * already durable as a job, so nothing is lost by leaving the stored collection alone until it ends.
 */
function schedulePush() {
  if (adopting || saveController) return;
  const now = Date.now();
  pendingSince ||= now;

  clearTimeout(pushTimer);
  // A change that arrives while an old one is still waiting normally just resets the clock. Once the
  // wait has outlived PUSH_MAX_WAIT_MS it doesn't: it goes now, so a long stream of changes is written
  // as a stream of snapshots rather than one at the very end.
  const overdue = now - pendingSince >= PUSH_MAX_WAIT_MS;
  pushTimer = setTimeout(
    () => {
      pushTimer = null;
      pendingSince = 0;
      pushCollectionNow();
    },
    overdue ? 0 : PUSH_DEBOUNCE_MS,
  );
}

/** Writes of this grid that have failed in a row, so a refusing server isn't hammered. */
let pushFailures = 0;

/**
 * What the server was last told about each clip, as `link -> signature`.
 *
 * The page pushes the whole grid on a debounce, so it always knows what the server has; this is
 * just the cheap way of working out what's changed since. It's what lets the write made during
 * unload be a patch of a dozen cards rather than a PUT of five thousand — and only the small one
 * has any chance of surviving the page going away.
 */
let pushedCards = new Map();

/** The facts about a clip the server stores, squashed to something comparable. */
const signatureOf = (card) => `${card.url ?? ""}|${card.size ?? 0}|${card.probed === true}|${card.linkFailed === true}|${card.selected !== false}|${card.name ?? ""}`;

/** The clips whose stored card the server doesn't have yet. */
function unsyncedClips() {
  return state.clips.filter((clip) => pushedCards.get(clip.link ?? "") !== signatureOf(cardForClip(clip)));
}

/**
 * Records what the server now holds, so the next diff only reports what changed after this point.
 *
 * Defaults to the page's own grid, which is right after a write the page just made. It's passed the
 * server's cards after an adoption instead — the page is sometimes deliberately ahead there (a link
 * resolved moments before a sibling's write landed is kept rather than paid for twice), and that
 * difference is exactly what a later patch needs to report.
 */
function markPushed(cards = state.clips.map(cardForClip)) {
  pushedCards = new Map(cards.map((card) => [card.link ?? "", signatureOf(card)]));
}

async function pushCollectionNow({ keepalive = false } = {}) {
  if (saveController) return;
  // The reply is deliberately not adopted: the page is the only writer for its own browser, and
  // replacing `state.clips` would swap every clip object out from under the size pump and the link
  // pass, both of which hold references to the ones currently in flight.
  const answer = await saveCollection(state.clips, { keepalive });
  if (answer.ok) {
    pushFailures = 0;
    markPushed();
    tabBridge.announceCollection();
    return;
  }

  // A collection is a convenience, so a failed write is a message rather than an error state — but
  // it has to be a message. Before this, a grid the server refused (a five-thousand-clip list that
  // outgrew the body cap, say) was lost on the next reload with nothing on screen to explain it.
  setStatus(
    answer.reason === "unreachable"
      ? "Can't reach the server — your collection isn't saved yet."
      : `The server wouldn't store your collection (HTTP ${answer.reason}) — it may be too large.`
  );

  // Re-arm the write, so a grid that didn't land isn't simply gone until the user happens to tick
  // something. Bounded, because a server refusing the body will keep refusing it.
  if (pushFailures++ < PUSH_MAX_ATTEMPTS) schedulePush();
}

/**
 * The last write a page makes before it's gone, in whichever form can still arrive.
 *
 * A request started from `pagehide` is only finished by the browser if it's small — the keepalive
 * budget is 64 KiB per origin, and a big grid is multiples of that — so a full-grid `PUT` from here
 * is a write that's usually dropped. The diff is what makes the last few seconds of work cheap
 * enough to survive: sizes and links are the only things still landing at this point (a tick already
 * went up through `PATCH`), and they touch a handful of clips, not thousands.
 *
 * Membership is the exception. A patch can update and add cards but can never remove one, so a grid
 * that changed shape since the last write has to go up whole — there's no smaller correct answer.
 */
async function flushCollectionOnLeave() {
  const changed = unsyncedClips();
  if (!changed.length) return;

  // A patch can add and update cards but can never remove one, so it's only a correct write when
  // nothing has been removed since the last one — which, since the page is the only writer for its
  // own grid, is exactly "the server holds as many cards as the page does".
  const removed = pushedCards.size > state.clips.length;
  if (!removed && changed.length < state.clips.length) {
    const answer = await patchCards(changed, { keepalive: "auto" });
    if (answer.ok) {
      markPushed();
      tabBridge.announceCollection();
      return;
    }
    // A patch the server refused says nothing about the grid fitting either, and retrying the big
    // write from a page that's already unloading is the one thing worth avoiding.
    if (answer.reason !== "gone") return;
  }
  await pushCollectionNow({ keepalive: "auto" });
}

/**
 * Persists a selection change on its own, without re-sending the grid.
 *
 * A `null` from the server means the collection isn't there any more (a restart, or the entry aged
 * out), so the whole grid goes back up rather than the tick silently vanishing.
 *
 * A tick is a change to the browser's grid like any other, so siblings hear about it too. They can't
 * be told by the patch itself: `PATCH` reaches the server, and the server has no way to speak back to
 * the other tabs. Without the announcement a tick lands everywhere instantly except in the tabs that
 * were already open, which only catch up when they next load.
 */
async function persistSelection(clips) {
  if (adopting || saveController) return;
  const cards = await patchSelection(clips.map(selectionUpdate));
  if (cards === null) {
    schedulePush();
    return;
  }
  // The tick is on the server now, so it must stop counting as an unsent change — otherwise the
  // leave-flush would re-send every clip the user has ticked during the session.
  for (const clip of clips) pushedCards.set(clip.link ?? "", signatureOf(cardForClip(clip)));
  tabBridge.announceCollection();
}

onCollectionChange((kind, changed) => {
  if (kind === "selection") persistSelection(changed ?? []);
  else schedulePush();
});

/**
 * Draws the server's collection over the page.
 *
 * Skipped while this tab is mid-fetch or mid-save: those own the grid, and replacing it underneath
 * them would throw away work in progress. The check is repeated after the request for the same
 * reason — a fetch can start while we're waiting for the answer.
 *
 * Sizes and links are filled in behind the list exactly as after a fetch this page started, because
 * they're the same situation: cards that may still be missing a size or a disguised clip's link.
 */
async function adoptStoredCollection() {
  if (saveController || isFetching()) return;
  const cards = await loadCollection();
  if (!cards || saveController || isFetching()) return;

  adopting = true;
  mergeStoredCards(cards);
  resetPage();
  render();
  adopting = false;
  // The server's own cards, not the page's: adoption deliberately keeps a link the server has never
  // heard of, and the diff that drives the leave-flush has to know that clip still needs sending.
  markPushed(cards);

  probeClipSizes(state.clips);
  resolveMissingLinks();
}

/**
 * Lays the server's cards over the grid, keeping the clip objects the page already has.
 *
 * Membership and order follow the server exactly — a clip it doesn't list was removed, by this tab or
 * another — but a clip both sides have keeps *its own object*, with its identity intact. That matters
 * because the size pump and the link pass hold references to the clip objects they're working on, and
 * swapping those out for look-alikes would leave a probe writing its answer into an object nothing is
 * displaying any more.
 *
 * Fields are copied rather than the object replaced, with one exception: a video link this page has and
 * the server's copy doesn't is kept. That happens when a link was resolved a moment before a sibling's
 * write landed, and re-paying a whole clip page for it would be the worse outcome.
 */
function mergeStoredCards(cards) {
  const known = new Map();
  for (const clip of state.clips) {
    const key = clipKey(clip.link);
    if (key && !known.has(key)) known.set(key, clip);
  }

  const merged = [];
  for (const card of cards) {
    const fresh = clipFromCard(card);
    const clip = known.get(clipKey(fresh.link));
    if (!clip) {
      merged.push(fresh);
      continue;
    }
    if (fresh.url || !clip.url) clip.url = fresh.url;
    clip.title = fresh.title;
    clip.name = fresh.name;
    clip.game = fresh.game;
    clip.username = fresh.username;
    clip.thumbnail = fresh.thumbnail;
    clip.date = fresh.date;
    clip.sizeBytes = fresh.sizeBytes;
    clip.sizeProbed = fresh.sizeProbed;
    clip.linkFailed = fresh.linkFailed;
    clip.selected = fresh.selected;
    merged.push(clip);
  }

  state.clips = merged;
}

// ---- Fetching ----

// The clip-metadata pass (for pasted links) needs its own handle: it's an ordinary request this
// page either finishes or abandons. A profile scrape does not — it runs as a server job, so a
// refresh leaves it running and the next load re-attaches (see `resumeRunningJobs` at the foot of
// this file).
let fetchController = null;
let profileHandle = null;
// Whether the scrape behind `profileHandle` is this page's to stop. A scrape runs on the server's
// clock, so several pages can watch one at a time: a second tab, or this tab after a reload. Only
// the one that asked for it may cancel it — the others are viewers, and stopping the read would
// take it away from whoever is actually waiting on it.
let profileOwned = false;

// Which scrape this *tab* started, so a reload can claim it back and a second tab can't. See
// lib/scrape-ownership.js for why the server can't answer that question for a bare `GET`.
const scrapeClaim = createScrapeClaim(sessionStorage);

/**
 * Lets go of the scrape this page is watching — and stops it on the server only when this page
 * started it. A page that merely joined another tab's read stops following it instead, because the
 * other tab is the one waiting on the result.
 */
function releaseScrape() {
  const handle = profileHandle;
  const owned = profileOwned;
  profileHandle = null;
  profileOwned = false;
  if (!handle) return;
  // The claim is dropped here rather than in `watchScrape`'s tail, because this page stopped
  // watching first and that tail only runs for the handle it still holds. `ready` has already
  // settled by the time a claim can exist, so this resolves immediately.
  Promise.resolve(handle.ready).then((ready) => {
    if (ready.status === "attached") scrapeClaim.release(ready.job);
  });
  if (owned) handle.cancel();
  else handle.abandon();
}
// Size probing and link resolution both run on after a fetch finishes, so each needs its own
// handle: clearing the list, or starting another fetch, has to stop the old one from writing
// into clips that are no longer displayed.
let sizeController = null;
let linkController = null;

/**
 * Keeps the status line honest while a scrape is being read.
 *
 * Every answer carries the running total, so the count the user reads climbs with the grid instead
 * of freezing on whatever it was when the fetch began. A scrape that's already over is left to the
 * caller, which has the fuller sentence ("Added N…", "Stopped reading…").
 */
function reportScrapeProgress(snapshot, prefix) {
  // A finished scrape's answer is the last one the poller sends, and the caller reports the real
  // outcome a moment later — flashing "…so far" over it would only be a step backwards.
  if (snapshot.running === false) return;
  const count = typeof snapshot.count === "number" ? snapshot.count : 0;
  const caption = `${prefix} ${count} clip${count === 1 ? "" : "s"} so far`;
  setStatus(caption);
  // The bar runs for the whole fetch, not just the link pass: while we're still scraping we don't
  // know the total, so it slides on its own (indeterminate) under the live count.
  // A save owns the bar while it's running, and a link pass (which knows its total) owns it once
  // one is going, so the scrape only paints the bar when neither of those has claimed it.
  if (!saveController && !linkController) setProgress("indeterminate", caption);
}

/**
 * Scrapes one profile as a server-side job, dropping each page of clips into the collection the
 * moment it lands.
 *
 * It runs as a job so the clips stream in and the collection fills up live, rather than appearing
 * all at once at the end. Leaving the page mid-scrape doesn't stop it: the scrape carries on on the
 * server's clock and the next load re-attaches to it (see `resumeRunningJobs` at the foot of this
 * file), so the clips read so far are not thrown away.
 *
 * Resolves with the scrape's outcome plus how many clips this profile contributed.
 */
async function fetchProfile(url, at = 0) {
  return watchScrape((onSnapshot) => startProfileFetch(url, { onSnapshot }), profileNameFrom(url) || url, at);
}

/**
 * Reads one scrape to the end, from whichever side of it this page is on: `makeHandle` starts one
 * (`startProfileFetch`) or joins the one already running (`watchRunningProfile`).
 *
 * Everything after that is the same job, so it's the same code — collect the clips as they land,
 * keep the count in the status line climbing, and remember which clips this scrape contributed so
 * the finished (sorted) list can be laid back over the slots they occupy.
 *
 * `name` is only a hint: a page that joined a scrape it didn't start learns whose profile it is from
 * the snapshot's own `url`.
 */
async function watchScrape(makeHandle, name = "", at = 0) {
  // Which clips this profile put in the list, so the finished (sorted) list can be laid back over
  // the slots they occupy without disturbing anything else that's in the collection.
  const keys = new Set();
  // A page that joined a scrape it didn't start has no url of its own, but the snapshot carries the
  // one the scrape is reading — and it arrives before the `ready` continuation below runs.
  const label = () => (name ? `@${name}` : "that profile");

  const record = (snapshot) => {
    if (!name && snapshot.url) name = profileNameFrom(snapshot.url) || name || snapshot.url;
    // A running answer carries only the clips this page hasn't been sent yet; a finished one carries
    // the whole sorted list. Either way the collection grows in front of the user, and `addClips`
    // dedupes away anything already on the grid — which matters, because the answer that started the
    // watch and the poller's first answer can overlap.
    const incoming = snapshot.running === false ? snapshot.clips : snapshot.newClips;
    if (Array.isArray(incoming) && incoming.length) {
      for (const clip of addClips(incoming, at)) keys.add(clipKey(clip.link));
      // The collection is growing in front of the user, so the grid has to follow it.
      render();
    }
    // And the status line has to keep pace with the grid. Without this the count sat on "0 clips
    // so far" for the whole scrape while a thousand cards quietly appeared, which read as a fetch
    // that had stalled.
    reportScrapeProgress(snapshot, `Reading ${label()}…`);
  };

  const scrape = makeHandle(record);
  profileHandle = scrape;

  const ready = await scrape.ready;
  // A probe that found nothing running must not leave its handle behind. `isFetching()` reads the
  // handle, and a page that looks busy while nothing is running declines to adopt its own collection
  // — which is exactly how a refresh came back empty.
  if (ready.status !== "attached" && profileHandle === scrape) profileHandle = null;
  profileOwned = ownsScrape(ready, scrapeClaim.claimed());
  if (ready.status === "attached") {
    // Remember the id of a scrape this tab started, so a reload can claim it back. The server can't
    // tell a reload from a second tab — both arrive as a bare `GET` — so this is the only evidence.
    if (profileOwned) scrapeClaim.claim(ready.job);
    if (!name && ready.url) name = profileNameFrom(ready.url) || ready.url;
    setStatus(`Reading ${label()}… ${ready.count || 0} clips so far`);
    // The page is watching a job now, and the controls have to say so. A page that came back to a
    // read on reload set `profileHandle` but never re-synced, so the button stayed on "Fetch clips"
    // and "Clear collection" stayed live while a scrape was quietly filling the grid.
    syncFetchButton();
    syncClearButton();
  }

  const outcome = await scrape.promise;
  if (profileHandle === scrape) {
    profileHandle = null;
    profileOwned = false;
    // Back out of the claim: the scrape is over, and a stale id would only be a line of junk in
    // storage (job ids are UUIDs, so it could never be mistaken for a later one).
    if (ready.status === "attached") scrapeClaim.release(ready.job);
    syncFetchButton();
    syncClearButton();
  }
  // Walking away from a read this page didn't start isn't a failure — the other page is still
  // waiting on it. Say so rather than reporting a dropped connection.
  if (outcome.status === "lost" && scrape.isAbandoned() && !profileOwned) {
    return { outcome: { status: "detached" }, keys, name, ready };
  }
  return { outcome, keys, name, ready };
}

// ---- Sizes ----
//
// A clip's file size isn't in Medal's API at all — it has to be asked of the CDN — so it's a
// second job that runs after the clips themselves are known. Clips are queued as their links
// land and drained a batch at a time, so the totals start climbing within seconds of a profile
// appearing rather than after every one of a thousand links has resolved.
//
// The pump stays open while links are still arriving and waits on the queue instead of exiting
// the moment it runs dry: links land several a second, so a pump that quit between them would
// end up asking for one size per HTTP request.
const SIZE_BATCH = 150;

let sizeQueue = [];
let sizePump = null;
let sizeWake = null;
let sizeGeneration = 0;
// How many link-resolution passes are running. The size pump holds its batch open while this is
// non-zero, because more clips are on their way.
let activeLinkPasses = 0;

/** Queue a size probe for every clip in `clips` that has a link and doesn't have a size yet. */
function probeClipSizes(clips) {
  const fresh = clips.filter((clip) => clip.url && !clip.sizeBytes && !clip.sizeQueued);
  if (!fresh.length) return;
  // Claimed up front so a clip queued twice can't be probed twice; `sizeProbed` stays the
  // summary's signal for "this clip's size is final", which a queued clip's isn't yet.
  for (const clip of fresh) clip.sizeQueued = true;
  sizeQueue.push(...fresh);

  sizeController ??= new AbortController();
  sizePump ??= drainSizeQueue(sizeController.signal, sizeGeneration);
  // Only a full batch is worth a wake-up. Waking on every arrival would defeat the point: the
  // pump would send one request per clip as they trickle in. The remainder is flushed when the
  // last link pass finishes.
  if (sizeQueue.length >= SIZE_BATCH) wakeSizePump();
}

function wakeSizePump() {
  const wake = sizeWake;
  sizeWake = null;
  wake?.();
}

/** Sleep until there's something to probe, or nothing left to wait for. */
function waitForSizes(signal) {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      signal.removeEventListener("abort", done);
      sizeWake = null;
      resolve();
    };
    sizeWake = done;
    signal.addEventListener("abort", done, { once: true });
  });
}

async function drainSizeQueue(signal, generation) {
  try {
    while (!signal.aborted && generation === sizeGeneration) {
      // While links are still landing, hold out for a full batch: a request for a handful of
      // sizes costs the same round trip as one for the whole batch. Once the last link pass has
      // finished, whatever is left is everything there is, so send it.
      while (activeLinkPasses && sizeQueue.length < SIZE_BATCH && !signal.aborted) {
        await waitForSizes(signal);
      }
      if (!sizeQueue.length || signal.aborted) break;
      await probeSizes(sizeQueue.splice(0, SIZE_BATCH), setClipSize, signal);
      // Sizes are the grid's data too, so the server gets them. Debounced, so a thousand clips
      // arriving over a minute is a handful of writes rather than a thousand.
      schedulePush();
    }
  } finally {
    // Only the current pump may hand the slot back — a cleared-and-restarted queue means an
    // older, aborted pump is unwinding and must not clobber the one that replaced it.
    if (generation === sizeGeneration) {
      sizePump = null;
      sizeWake = null;
    }
  }
}

// ---- Clip links ----
//
// A profile read returns titles, thumbnails and clip links immediately, but most of a profile's
// clips are ones Medal disguises, and each of those costs a whole clip page to unlock. So the
// server hands those clips over without a video link and the page fills them in here, in the
// background, while you're already looking at the list.
const linkProgress = (fraction, text) => {
  // A save owns the bar while it's running; the link count would just fight it.
  if (saveController) return;
  // The pass opens at 0 resolved, but a 0% determinate bar is an empty track that reads as "gone"
  // (it replaces the sliding bar the scrape was showing). Keep the sliding "working" style until
  // the first link actually lands, then fill by fraction. null still hides the bar outright.
  setProgress(fraction === 0 ? "indeterminate" : fraction, text);
};

/**
 * Retires the fetch bar once a phase ends, but only if nothing still needs it. The bar runs for
 * the whole fetch, so a link pass finishing while a scrape is still adding clips (or the reverse)
 * must not blank it — the surviving phase repaints it on its next event. A save owns the bar
 * outright, so it's left alone too.
 */
function retireFetchBar() {
  if (!saveController && !linkController && !profileHandle) setProgress(null);
}

/** Clips we have no video link for and haven't already been told are unavailable. */
const missingLinks = () => state.clips.filter((clip) => !clip.url && !clip.linkFailed);

// Chasing a thousand links takes minutes, and a clip you save before its link lands is a clip
// that fails. So the collection is frozen for the duration, exactly as it is during a save.
let linksFrozen = false;

/**
 * Clearing is dead weight while anything is in flight, and so is the links box: pasting or
 * editing links during a fetch, a link pass or a save only invites a mismatch between what
 * the box says and what's actually running. Both clear buttons and the box share the same
 * "anything in flight" test, so they're kept in step here and every caller gets all three free.
 */
function syncClearButton() {
  const running = isFetching() || !!saveController;
  clearButton.disabled = running;
  clearCollectionButton.disabled = running;
  linksBox.disabled = running;
}

/** The filename panel belongs to whichever long job needs it, if any. */
function syncFilenameLock() {
  setFilenameLock(!!linkController || !!saveController);
}

function freezeForLinks() {
  if (linksFrozen) return;
  linksFrozen = true;
  setBusy(true); // cards, their checkboxes and ×, and select-all
  syncFilenameLock();
  syncClearButton();
  syncFetchButton();
}

/**
 * Hands the page back. Callers clear `linkController` first: the sync helpers below read it to
 * decide whether anything is still running, and a superseded pass never calls this at all.
 */
function thawLinks() {
  if (!linksFrozen) return;
  linksFrozen = false;
  // A save can overlap the pass and still be running, and it owns the freeze from then on.
  setBusy(!!saveController);
  syncFilenameLock();
  syncClearButton();
  syncFetchButton();
}

/**
 * Stops the link pass early. The links that have already arrived stay, so what's on screen is
 * exactly what can be saved — which is the reason stopping early is worth offering.
 */
function cancelLinkPass() {
  const controller = linkController;
  linkController = null;
  controller?.abort();
  // Clips still without a link at this point aren't going to get one from this pass. Say so on
  // the card and close their size out, otherwise they read "getting link…" forever and the
  // summary keeps a "+" for totals that will never arrive. They stay savable: a save does its
  // own lookup for a clip that has no url.
  const stranded = missingLinks();
  setLinksWaiting(stranded, false);
  for (const clip of stranded) setClipSize(clip, 0);
  thawLinks();
  linkProgress(null, "");
  setStatus("Stopped getting links — what's listed is ready to save.");
  // The links that did land, and the clips now marked "no link yet", are all grid state worth
  // keeping: a reload would otherwise chase the same links all over again.
  schedulePush();
}

/**
 * Fills in the video links of every clip still missing one, updating the cards and the progress
 * bar as they arrive. Runs detached from the fetch that produced the clips.
 */
async function resolveMissingLinks() {
  const targets = missingLinks();
  if (!targets.length) {
    // Nothing to chase: if a scrape had left the bar up, this is the phase that would have taken
    // it over, so retire it here rather than stranding an indeterminate bar with no owner.
    retireFetchBar();
    return;
  }

  // Only one pass at a time: a second fetch supersedes the first, and the old pass must not
  // clear the new pass's controller when it unwinds.
  linkController?.abort();
  const controller = new AbortController();
  linkController = controller;
  const { signal } = controller;

  const total = targets.length;
  let done = 0;
  let failed = 0;
  let unanswered = 0;
  linkProgress(0, `Getting clip links 0/${total}`);
  // Tell the size pump to keep its batch open: links are landing, so a size request that went
  // out now would be asking about one clip instead of the hundred that follow it.
  activeLinkPasses++;
  freezeForLinks();

  try {
    await resolveClipUrls(
      targets,
      (clip, url) => {
        // `undefined` means nobody answered for this clip — the server was unreachable or the
        // stream broke. It is not a verdict on the clip, so the card must not read "unavailable"
        // and the clip must stay in `missingLinks()` for the next pass to try again. Its size
        // stays open too: a clip we may yet link has a size we may yet learn.
        if (url === undefined) {
          setLinksWaiting([clip], false);
          done++;
          unanswered++;
          linkProgress(done / total, `Getting clip links ${done}/${total}`);
          return;
        }

        setClipUrl(clip, url);
        // A clip we're never going to link also has a size we're never going to learn, so close
        // it out — otherwise the summary keeps its "still counting" plus sign forever.
        if (url) probeClipSizes([clip]);
        else setClipSize(clip, 0);

        done++;
        if (!url) failed++;
        linkProgress(done / total, `Getting clip links ${done}/${total}${failed ? ` · ${failed} unavailable` : ""}`);
        // Debounced, so a pass that resolves a thousand links is a handful of writes, not a
        // thousand. A disguised clip's link costs a whole clip page to obtain; losing one to a
        // reload means paying for it again.
        schedulePush();
      },
      { signal }
    );
  } finally {
    activeLinkPasses--;
    wakeSizePump();
    // Only the pass still holding `linkController` may hand the page back — a superseded pass
    // leaves it frozen for the pass that replaced it, and a cancelled pass has thawed already.
    // Clearing it first matters: the sync helpers below read `linkController` to decide whether
    // anything is still running, so thawing while it's set would just re-lock everything.
    const current = linkController === controller;
    if (current) linkController = null;
    if (current && !signal.aborted) thawLinks();
  }

  if (signal.aborted) return;

  retireFetchBar();
  // Two different endings: clips Medal said no to, and clips the server never spoke about. The
  // second group is still on the page and still savable, so it must not read as a loss.
  const notes = [];
  if (failed) notes.push(`${failed} clip${failed === 1 ? "" : "s"} couldn't be read`);
  if (unanswered) notes.push(`${unanswered} clip${unanswered === 1 ? "" : "s"} didn't get an answer`);
  if (notes.length) setStatus(`${notes.join(", and ")}.`);
}

/**
 * Insert `clips` into the list at `at`, skipping anything already there, and return the ones that
 * were genuinely new.
 *
 * Fetching a profile puts its clips at the front, so a profile read after a paste lands above
 * what was already showing; pasted clips go at the end. The returned clips are the caller's hook
 * for later finding exactly what it contributed — a profile scrape needs it to re-order its own
 * clips once the finished list arrives.
 *
 * A clip with no video link is still accepted when the server says it can fetch one later
 * (`needsUrl`); a clip that came back blank is a link we couldn't read, and stays out.
 */
function addClips(clips, at = 0) {
  const known = new Set(state.clips.map((clip) => clipKey(clip.link)));
  const fresh = clips.filter((clip) => (clip.url || clip.needsUrl) && !known.has(clipKey(clip.link)));
  if (!fresh.length) return [];

  // Fresh clips are ticked by default; the user can untick any of them to leave it out of a save.
  for (const clip of fresh) clip.selected = clip.selected !== false;
  state.clips = [...state.clips.slice(0, at), ...fresh, ...state.clips.slice(at)];
  // Every path that puts clips on the page comes through here — a paste, a profile scrape's live
  // pages, and a page that re-attached to a scrape mid-flight — so this is the one place that has to
  // remember them. Debounced, so a scrape that streams a thousand clips writes a handful of times.
  schedulePush();
  return fresh;
}

/**
 * Puts the clips one profile contributed back into the order its finished scrape reports.
 *
 * A big profile is read from both ends and then game by game, so its pages arrive out of order
 * and the live list is only roughly sorted while it fills. The finished list is the sorted one, so
 * the slots those clips occupy are refilled from it. The clip objects themselves are untouched, so
 * anything the user ticked and any link or size that landed meanwhile is kept.
 */
function applyProfileOrder(keys, sorted) {
  if (keys.size < 2 || !Array.isArray(sorted) || sorted.length < 2) return;

  const rank = new Map();
  sorted.forEach((clip, index) => {
    const key = clipKey(clip.link);
    if (!rank.has(key)) rank.set(key, index);
  });

  const slots = [];
  state.clips.forEach((clip, index) => {
    if (keys.has(clipKey(clip.link))) slots.push(index);
  });
  if (slots.length < 2) return;

  const ordered = slots
    .map((index) => state.clips[index])
    .sort((a, b) => (rank.get(clipKey(a.link)) ?? 0) - (rank.get(clipKey(b.link)) ?? 0));
  slots.forEach((slot, index) => {
    state.clips[slot] = ordered[index];
  });
}

/**
 * Reads profiles one at a time: each one can take a while, and doing them together just makes
 * all of them slow at once with no visible progress.
 *
 * `notes` are the phrases worth showing once the fetch is over — a per-profile breakdown only
 * when there's more than one profile to break down, then anything that came up short. The
 * handle comes from the link rather than the API's displayName because it's always present (a
 * profile with no clips has no clip to read a displayName off) and it's what the user typed.
 */
async function fetchProfiles(profiles, at = 0) {
  const counts = [];
  const problems = [];
  let added = 0;

  for (const url of profiles) {
    const { outcome, keys, name } = await fetchProfile(url, at);
    if (outcome.status === "cancelled" || outcome.status === "detached") {
      problems.push(`Stopped reading @${name}.`);
      break;
    }
    if (outcome.status !== "result") {
      problems.push(`Couldn't read @${name} — ${outcome.message || "the connection dropped."}`);
      continue;
    }

    // The clips have been landing page by page all along; what's left is to lay them out in the
    // order the finished scrape reports, since a big profile is read from both ends.
    added += keys.size;
    applyProfileOrder(keys, outcome.clips);

    // A profile that failed has to say so. Before this, `error` was dropped on the floor and
    // every failure — rate limit, dead profile, Medal being down — looked like "@: 0", i.e.
    // indistinguishable from a profile that simply has nothing on it.
    if (outcome.error) {
      problems.push(`Couldn't read @${name} — ${outcome.error}`);
      continue;
    }

    // A profile that came back empty is worth its own sentence rather than a "0 from @name"
    // count, which reads like a bug when it's just a quiet profile.
    if (!outcome.clips.length) {
      problems.push(`@${name} has no public clips.`);
      continue;
    }

    counts.push(`${outcome.clips.length} from @${name}`);
    if (outcome.note) problems.push(`@${name}: ${outcome.note}`);
  }

  // With one profile, its count *is* the headline total, so spelling it out again just repeats
  // the number already in front of the user.
  const breakdown = profiles.length > 1 ? [counts.join(", ")] : [];
  return { notes: [...breakdown, ...problems], added };
}

async function onFetchClicked() {
  // The button doubles as the cancel control while a fetch is running.
  if (profileHandle || fetchController || linkController) {
    // Only a scrape this page started can actually be stopped; on one it merely joined, the button
    // detaches and the other page keeps its read.
    const joinedOnly = !!profileHandle && !profileOwned;
    const hadOwnWork = !!fetchController || !!linkController;
    releaseScrape();
    fetchController?.abort();
    if (linkController) cancelLinkPass();
    syncFetchButton();
    syncClearButton();
    // Otherwise the page looks like it did nothing at all: the grid keeps filling, because the read
    // really is still going and this page was never in a position to stop it.
    if (joinedOnly && !hadOwnWork) {
      setStatus("Stopped following that profile read — it's still running in the tab that started it.");
    }
    return;
  }

  const parsed = parseLinks(linksBox.value);
  const known = new Set(state.clips.map((clip) => clipKey(clip.link)));
  const newClips = parsed.clips.filter((url) => !known.has(clipKey(url)));

  // The box is left exactly as the user typed it: Fetch never edits it. Rewriting it to drop
  // already-known clips used to look like the button had cleared their input, and re-fetching is
  // already prevented by the `known` filter above, so the rewrite only ever cost them their text.
  if (!parsed.profiles.length && !newClips.length) {
    setStatus(known.size ? "Nothing new to fetch." : "Paste some Medal links first.");
    return;
  }

  fetchController = new AbortController();
  const { signal } = fetchController;
  syncFetchButton();
  syncClearButton();

  try {
    const notes = [];
    let added = 0;
    // Profiles first: they know where their clips belong, and clips they return are then
    // recognised as duplicates by the clip pass below.
    const profileResult = await fetchProfiles(parsed.profiles, 0);
    notes.push(...profileResult.notes);
    added += profileResult.added;

    // Cancelled means cancelled — including a profile-only paste, where nothing downstream would
    // otherwise notice. Without this the tail below runs anyway: it starts a fresh link pass, which
    // refreezes the page the user just unfroze and replaces "Stopped reading @name." with "Getting
    // clip links…", so the cancel looks like it did nothing. The report still goes out, because
    // what the user did was stop something and they're owed to know it stopped.
    if (signal.aborted) {
      resetPage();
      render();
      setStatus(notes.join(" ") || "Fetch cancelled.");
      schedulePush();
      return;
    }

    if (newClips.length) {
      setStatus(`Fetching ${newClips.length} clip${newClips.length === 1 ? "" : "s"}…`);
      const results = await fetchClipInfo(newClips, { signal });
      added += addClips(results).length;
      const notFound = results.filter((result) => !result.url).length;
      if (notFound) notes.push(`${notFound} link${notFound === 1 ? "" : "s"} couldn't be read`);
    }

    resetPage();
    render();
    // "Added N" leads, because that's the thing the user did. Anything else goes after it as a
    // separate sentence rather than being crammed in with "·" separators, which read like one
    // run-on figure ("Added 167 clips · @exampleuser: 167") and repeated the total back.
    const summary = added
      ? `Added ${added} clip${added === 1 ? "" : "s"} to your collection.`
      : notes.length
        ? ""
        : "Nothing new to add — those clips are already in your collection.";
    setStatus([summary, notes.join(" ")].filter(Boolean).join(" "));
    // Sizes and links fill in behind the list rather than before it, which is the whole point:
    // the collection is visible straight away instead of after the slowest lookup. Pasted clip
    // links arrive with their url already in hand, so they can be sized immediately; the links
    // we're missing are chased in the background and sized as each one lands. Everything goes
    // through one queue because two overlapping size probes would cancel each other out.
    probeClipSizes(state.clips);
    resolveMissingLinks();
    // The new clips are the grid now, so the grid goes to the server. Debounced, so a multi-profile
    // fetch that added four pages writes once rather than four times.
    schedulePush();
  } catch (error) {
    if (error?.name === "AbortError") setStatus("Fetch cancelled.");
    else setStatus(`Fetch failed: ${error?.message || error}`);
  } finally {
    fetchController = null;
    syncFilenameLock();
    syncClearButton();
    syncFetchButton();
  }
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
// one progress bar from two polls. Declared here rather than beside `resumeSave` because the boot
// sequence at the foot of this file runs before that function is reached.
let saveResumeInFlight = false;

/**
 * Puts the page in its "a save is running" state. `cancel` is how the button stops it — the batch
 * on the server, not merely this page's view of it.
 */
function enterSavingState(cancel) {
  saveController = { cancel };
  // A save is running, so its own poll is asking about it every second and a half; the idle watch
  // would only be asking the same question slower, on top.
  stopJobWatch();
  setBusy(true);
  syncFilenameLock();
  setSaveButtonMode("cancel");
  syncClearButton();
  syncFetchButton();
}

/** Hands the page back once a batch is over. */
function leaveSavingState() {
  saveController = null;
  saveHandle = null;
  // The save's own poll was the only thing asking about this batch; now that it's over, the slow
  // idle watch is what notices the next one.
  startJobWatch();
  setSaveButtonMode("save");
  setBusy(linksFrozen);
  syncFilenameLock();
  syncClearButton();
  syncFetchButton();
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
  // was up nothing was written to the stored collection (see `schedulePush`) — so the working list is
  // restored from the server rather than left showing a finished batch's tiles.
  if (locked) adoptStoredCollection();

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
    setStatus(`Stopped — ${ok} saved, ${bad} failed before you cancelled.`);
  } else {
    setStatus(
      bad
        ? `Saved ${ok} clip${ok === 1 ? "" : "s"} to the downloads folder — ${bad} failed.`
        : `Saved ${ok} clip${ok === 1 ? "" : "s"} to the downloads folder.`,
    );
  }
}

async function startSave() {
  const clips = selectedClips();
  if (!clips.length) {
    setStatus("Tick at least one clip to download.");
    return;
  }

  // Whatever was waiting to be written goes now: `saveController` blocks pushes from here on, so a
  // tick made seconds before pressing Download would otherwise never reach the server.
  if (pushTimer !== null) {
    stopPush();
    pushCollectionNow();
  }

  const progress = createProgress(clips.length, setProgress);
  const download = startDownload(clips, { onSnapshot: progress.onSnapshot });
  // Locked before the request goes out, so the button is "Cancel" the whole time and nothing else
  // can start.
  enterSavingState(download.cancel);
  setProgress(0, `Starting ${clips.length} download${clips.length === 1 ? "" : "s"}…`);
  await followSave(download, progress);
}

async function onSaveClicked() {
  if (saveController) {
    saveController.cancel();
    return;
  }

  if (!selectedClips().length) {
    setStatus("Tick at least one clip to download.");
    return;
  }

  startSave();
}

/** Empties the links box only. Disabled while anything is in flight, so it never races a job. */
function onClearTextClicked() {
  linksBox.value = "";
  // The box grew to fit the links that were just cleared; without this it stays at that height.
  autoGrowLinks();
  setStatus("Cleared the links box.");
  syncFetchButton();
}

/** Empties the collection only, leaving the links box untouched. */
function onClearCollectionClicked() {
  // Stop anything in flight first: a running probe would otherwise keep writing sizes into
  // clip objects that are no longer displayed. A scrape this page only joined is left running —
  // it belongs to the tab that asked for it.
  releaseScrape();
  fetchController?.abort();
  linkController?.abort();
  linkController = null;
  sizeController?.abort();
  sizeController = null;
  sizeQueue = [];
  sizeGeneration++;
  sizePump = null;
  linksFrozen = false;
  setBusy(false);
  state.clips = [];
  // The collection is the browser's, not this tab's, so clearing it clears it for every tab — which
  // is what the button says it does. The announcement is what makes the others empty themselves
  // immediately rather than on their next load.
  stopPush();
  clearStoredCollection();
  // The server no longer holds any of this grid, so nothing may be *merged* back into it: a patch
  // after a clear would resurrect the cards the user just deleted. Forgetting what was pushed makes
  // the page and the server agree that the grid is empty, which is what `unsyncedClips()` compares.
  markPushed([]);
  tabBridge.announceCollection();
  resetFilter();
  resetPage();
  render();
  setStatus("Cleared your collection.");
  syncFilenameLock();
  syncClearButton();
  syncFetchButton();
}

// ---- Page setup ----

fetchButton.onclick = onFetchClicked;
saveButton.onclick = onSaveClicked;
clearButton.onclick = onClearTextClicked;
clearCollectionButton.onclick = onClearCollectionClicked;
selectAll.onchange = () => setAllSelected(selectAll.checked);

/** The links box grows and shrinks to fit exactly what's typed or pasted — it never scrolls. */
function autoGrowLinks() {
  linksBox.style.height = "auto";
  linksBox.style.height = `${linksBox.scrollHeight}px`;
}

/**
 * Whether a profile read, the metadata pass, or the link pass is in progress. Three places ask the
 * same question — the Fetch button's label, the Clear buttons, and the leave prompt — and a link
 * pass outlives the fetch that started it, so "running" has to mean all three or the button goes
 * back to "Fetch clips" mid-pass and the only way to stop it disappears.
 */
function isFetching() {
  return !!profileHandle || !!fetchController || !!linkController;
}

/**
 * Disabled while a download is running (so you can't start a fetch mid-save) or when there's
 * nothing to fetch — except while a fetch is in flight, when the button is the "Cancel" control.
 */
function syncFetchButton() {
  const running = isFetching();
  // `setFetchButtonMode` re-enables the button, so the disabled state has to be applied after it.
  setFetchButtonMode(running ? "cancel" : "fetch");
  fetchButton.disabled = !!saveController || (!running && linksBox.value.trim() === "");
}

linksBox.addEventListener("input", () => {
  autoGrowLinks();
  syncFetchButton();
});

// ---- Leaving the page ----
//
// A save and a profile scrape both run on the server's clock, so leaving the page doesn't stop them
// — it only detaches this page, and the next load picks them up again (see `resumeRunningJobs`
// below). Cancelling them here would undo the whole point of that: closing a second tab used to stop
// a batch that tab had merely looked at. What genuinely dies with the page is the in-page work — the
// metadata pass, the link pass and the size pump — so that's all this stops.
//
// The prompt follows the same split, and it matters more than it looks: a save is the job that runs
// for minutes, so "refreshing kills your download" is the impression a blanket prompt would leave,
// and it would be wrong. While a save is in flight a refresh is free, and the page says nothing. The
// collection used to be a reason to prompt too; now that the server holds it, a refresh brings it
// back and the prompt would be a click for a loss that doesn't happen.

installLeaveWarning({
  fetching: isFetching,
  saving: () => !!saveController,
  sizing: () => !!sizePump,
});

window.addEventListener("pagehide", (event) => {
  // Only when the page is really going away (a refresh, a close, a navigation) — not when it's
  // merely frozen for the back/forward cache, where it may come straight back with its jobs intact.
  if (event.persisted) return;
  // A change that hasn't reached the server yet is a change that's about to be lost. This is the one
  // moment where waiting is worth less than the round trip it costs, so anything still owed goes out
  // now rather than being cancelled with the page. Asked unconditionally rather than only when a
  // timer is pending: a write that failed and gave up, or a grid adopted while deliberately ahead of
  // the server, both leave changes owed with nothing scheduled.
  stopPush();
  // `keepalive` is what lets the request outlive the page at all — without it the browser is free
  // to drop the write the instant it starts unloading, which meant a refresh routinely lost the
  // last half-second of work. It's size-gated inside the client, because the browser *fails* (not
  // downgrades) a keepalive request over its 64 KiB budget, and a big grid is over it — which is
  // also why this sends the diff rather than the grid.
  flushCollectionOnLeave();
  // The BroadcastChannel is this tab's only handle on its siblings, and a tab that's gone away has no
  // business holding one: an unclosed channel keeps the tab's message port alive in the browser until
  // the document is collected, which is exactly the thing that makes a "torn down" page linger.
  tabBridge.close();
  // The in-page work dies with the page anyway; aborting it here is what stops a half-finished pass
  // trying to paint into a DOM that's already gone.
  fetchController?.abort();
  linkController?.abort();
  sizeController?.abort();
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
  refreshJobWatches();
});

// ---- Boot ----

// The links box is cleared explicitly in case the browser re-populates the form field on reload — a
// refresh is meant to drop those links too. The grid is the one thing that comes back, and it comes
// back from the server: `resumeRunningJobs` below draws a batch's own clip list when a save is in
// flight, and the stored collection otherwise.
linksBox.value = "";
autoGrowLinks();

syncFetchButton();
syncClearButton(); // keeps the links box and Clear button in their "nothing running" state
render();
resumeRunningJobs();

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
 * The stored collection is asked for *first*, and the job probes start only once it has landed.
 * That order is the whole reason they can coexist: a scrape adds clips to whatever grid is on the
 * page, so a page that probes first and adopts later would fill the grid with a profile's clips and
 * then have them overwritten by the stored collection — or, if the adoption declined because a probe
 * had already claimed the page, would push its half-built grid to the server and quietly delete the
 * clips that were already saved. Adopting first means a scrape's clips land *on top of* the
 * collection, which is what the user sees when they add a profile to a list they already had.
 *
 * A save is the exception and is left alone: a batch replaces the grid with its own work list,
 * because the tiles under a progress bar have to be the clips it's counting.
 */
async function resumeRunningJobs() {
  // Awaited rather than fired alongside the probes, for the reason above. It resolves even when the
  // server is unreachable — `loadCollection` swallows the failure — so a dead server costs a failed
  // request, not a page that never asks about its jobs.
  await adoptStoredCollection();
  // Only now. The idle watch asks its first question the instant it starts, and a save it found
  // would attach mid-adoption and have the two overwrite each other's grid.
  startJobWatch();
  resumeSave();
  resumeScrape();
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
    isIdle: () => !saveController && !isFetching(),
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

// A tab that has been in the background has been throttled, so its bar is showing whatever it read
// before it was hidden. Coming to the front is the moment the user wants to know where the job
// actually got to, so it asks straight away instead of waiting for the tab's own timer.
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") refreshJobWatches();
});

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
 * The link pass is deliberately *not* restarted. A disguised clip costs a whole clip page to unlock
 * and the pass is slow by design; a save is using the same CDN socket pool right now, and starting
 * the walk underneath it would slow the download the user is actually waiting on. So a card whose
 * link this page never got says "no link yet" — the same honest wording `cancelLinkPass` uses — and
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
  probeClipSizes(state.clips);

  const stranded = missingLinks();
  setLinksWaiting(stranded, false);
  for (const clip of stranded) setClipSize(clip, 0);
}

/**
 * Follows a scrape this page found rather than started, dropping its clips into the collection as
 * they land — the same thing a live fetch does, from the other side.
 *
 * If this tab started the scrape before it reloaded, it asks for that one by id: up to four reads
 * run at once and a bare `GET` attaches to whichever the server lists first, so without the id a
 * reload can land on a different profile's scrape and fill the grid with clips nobody asked for.
 * With no claim (a second tab, or a plain load) it asks blind, which is the documented way to
 * browse whatever is running — and `ownsScrape` then declines to let it be cancelled.
 */
async function resumeScrape() {
  let watched;
  try {
    watched = await watchScrape(
      (onSnapshot) => watchRunningProfile({ onSnapshot, job: scrapeClaim.claimed() }),
      "",
      0,
    );
  } catch {
    // A probe that threw before its first answer is a load like any other: the grid the page has
    // already drawn stays up, and the next load asks again.
    return;
  }
  const { outcome, keys, name, ready } = watched;
  // Nothing was running (or it ended before we got here): an ordinary load, and not worth a word.
  if (ready.status !== "attached") return;

  // Sizes and links are filled in behind the list, exactly as after a fetch this page started.
  probeClipSizes(state.clips);
  resolveMissingLinks();

  if (outcome.status === "cancelled") {
    setStatus(`Stopped reading ${name ? `@${name}` : "that profile"}.`);
    return;
  }
  if (outcome.status !== "result") return;

  applyProfileOrder(keys, outcome.clips);
  resetPage();
  render();
  const who = name ? `@${name}` : "that profile";
  if (outcome.error) setStatus(`Couldn't finish reading ${who} — ${outcome.error}`);
  else setStatus(`Read ${outcome.clips.length} clip${outcome.clips.length === 1 ? "" : "s"} from ${who}.`);
}

