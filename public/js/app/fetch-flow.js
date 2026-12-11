// Reading clips onto the page: pasted links, profile scrapes, sizes and disguised links.
//
// Three buttons' worth of work sits behind "Fetch clips", and none of it finishes when the click
// does. A profile read runs as a server job so a refresh doesn't throw away four hundred clips; the
// sizes of a thousand clips are asked of the CDN in batches while the user is already looking at the
// list; and most of a profile's clips are ones Medal disguises, each costing a whole clip page to
// unlock, so those are chased in the background for minutes after the clips themselves appeared.
//
// So this module owns the page's *in-page* work — the metadata pass, the size pump and the link pass
// — as distinct from the two server jobs it follows: ./profile.js and ./download.js are the asking
// half, and ../lib/job-poll.js is the loop. A scrape and a save outlive the page; these three die
// with it, which is exactly why the departure handlers in ../main.js stop them and nothing else.
//
// The three talk to each other constantly — a link landing feeds the size pump, the size pump holds
// its batch open while a link pass is still running, the link pass owns the progress bar the scrape
// was showing — so they live in one file rather than three. What they deliberately can't reach are
// the page's *controls*: the buttons, the status line, the progress bar. Those arrive as
// collaborators, the same way `createCollectionSync` takes its own, so the whole flow can be driven
// from a test with no page.
//
// The one thing it does *not* take is a callback per control. Whether a fetch is running, whether
// the size pump is draining, whether a link pass has the collection frozen — those used to be read
// through a getter handed in from the page, and written by calling `syncClearButton()` and
// `syncFetchButton()` and `syncFilenameLock()` and `setBusy()` in a pack at the end of every step
// (sixteen such calls in this file alone). Now the flow *publishes* its own flags to `store` and the
// page subscribes, so a step ends with one `publishFlags()` and the page decides what that means for
// its controls. Same collaborators, minus the pack.

import { state } from "./state.js";
import { createStore } from "../lib/store.js";
import { parseLinks } from "../lib/links.js";
// Relative, not the "@shared/" import-map specifier: this module is loaded directly by `node --test`.
import { clipKey, profileNameFrom } from "../../../shared/medal-links.js";
import { fetchClipInfo } from "./metadata.js";
import { probeSizes } from "./download.js";
import { startProfileFetch, watchRunningProfile } from "./profile.js";
import { createScrapeClaim, ownsScrape } from "../lib/scrape-ownership.js";
import { resolveClipUrls } from "./resolve.js";

/**
 * The fetch side of the page: everything "Fetch clips" starts, and everything that has to be
 * stopped when the page goes away or the collection is cleared.
 *
 * Collaborators are the page's controls, which this module must not reach for itself:
 *   `store`             — the page's shared flags (see ../lib/store.js). This flow *writes*
 *                         `fetching`, `sizing`, `linksFrozen` and `linkPassRunning`, and reads
 *                         `saving` to know whether a save owns the grid and the progress bar.
 *   `grid`              — the grid's write scheduler (see ./collection.js)
 *   `ui`                — the page's render controls (see ../ui/render.js): `setStatus`,
 *                         `setProgress`, `setClipSize`, `setClipUrl`, `setLinksWaiting`, `render`,
 *                         `resetPage`. They arrive as one object because they're one module's
 *                         exports and always travel together — the same reason `grid` and `store`
 *                         are single arguments.
 *   `resetRetry`        — drop the last batch's "Retry N failed" offer
 *   `linksBox`          — the textarea the links are pasted into
 *   `storage`           — sessionStorage: the scrape claim this tab carries across a reload
 *
 * `store` is required rather than defaulted: the flags are the interface between the two flows and
 * the page, so a flow that can't publish them isn't wired up, not running quietly.
 */
export function createFetchFlow({
  store,
  grid,
  ui = {},
  resetRetry = () => {},
  linksBox,
  storage = globalThis.sessionStorage,
} = {}) {

// The render controls, pulled out of `ui` so the body reads the same as when each was its own
// argument. Defaults keep a flow built with no page (a test) callable.
const {
  setStatus = () => {},
  setProgress = () => {},
  setClipSize = () => {},
  setClipUrl = () => {},
  setLinksWaiting = () => {},
  render = () => {},
  resetPage = () => {},
} = ui;

// ---- The page's flags ----
//
// Four of the page's flags belong to this flow. They're recomputed from the handles below — never
// tracked alongside them — because a flag that has to be remembered at every mutation is a flag that
// eventually gets forgotten at one. `publishFlags` is cheap and only notifies on a real change, so
// it's called wherever a handle changes rather than being rationed.
const saveOwnsGrid = () => store.get("saving");

function publishFlags() {
  store.set({
    fetching: !!profileHandle || !!fetchController || !!linkController,
    sizing: !!sizePump,
    linksFrozen,
    linkPassRunning: !!linkController,
  });
}

// ---- Fetching ----

// The clip-metadata pass (for pasted links) needs its own handle: it's an ordinary request this
// page either finishes or abandons. A profile scrape does not — it runs as a server job, so a
// refresh leaves it running and the next load re-attaches (see `resumeRunningJobs` in ../main.js).
let fetchController = null;
let profileHandle = null;
// Whether the scrape behind `profileHandle` is this page's to stop. A scrape runs on the server's
// clock, so several pages can watch one at a time: a second tab, or this tab after a reload. Only
// the one that asked for it may cancel it — the others are viewers, and stopping the read would
// take it away from whoever is actually waiting on it.
let profileOwned = false;

// Which scrape this *tab* started, so a reload can claim it back and a second tab can't. See
// lib/scrape-ownership.js for why the server can't answer that question for a bare `GET`.
const scrapeClaim = createScrapeClaim(storage);

/**
 * Lets go of the scrape this page is watching — and stops it on the server only when this page
 * started it. A page that merely joined another tab's read stops following it instead, because the
 * other tab is the one waiting on the result.
 */
function releaseScrape() {
  const handle = profileHandle;
  profileHandle = null;
  profileOwned = false;
  if (!handle) return;
  // Ownership — "is this scrape mine to stop?" — is only knowable once `ready` has answered, because
  // that's when `watchScrape` learns whether this page started the scrape or merely joined another
  // tab's. A release that races the start request therefore can't decide synchronously: `profileOwned`
  // is still `false`, and a scrape this page *did* start looks identical to one it only joined.
  // Deciding on that guess would either strand an owned scrape (abandon it) or stop a read the other
  // tab is waiting on (cancel it). So wait for the answer and act on the real ownership.
  Promise.resolve(handle.ready).then((ready) => {
    // Read ownership before dropping the claim, since a reconnecting owner is recognised by it.
    const mine = ownsScrape(ready, scrapeClaim.claimed());
    if (ready.status === "attached") scrapeClaim.release(ready.job);
    if (mine) handle.cancel();
    else handle.abandon();
  });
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
  if (!saveOwnsGrid() && !linkController) setProgress("indeterminate", caption);
}

/**
 * Scrapes one profile as a server-side job, dropping each page of clips into the collection the
 * moment it lands.
 *
 * It runs as a job so the clips stream in and the collection fills up live, rather than appearing
 * all at once at the end. Leaving the page mid-scrape doesn't stop it: the scrape carries on on the
 * server's clock and the next load re-attaches to it (see `resumeRunningJobs` in ../main.js), so the
 * clips read so far are not thrown away.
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
  publishFlags();

  const ready = await scrape.ready;
  // A probe that found nothing running must not leave its handle behind. `isFetching()` reads the
  // handle, and a page that looks busy while nothing is running declines to adopt its own collection
  // — which is exactly how a refresh came back empty.
  if (ready.status !== "attached" && profileHandle === scrape) profileHandle = null;
  profileOwned = ownsScrape(ready, scrapeClaim.claimed());
  publishFlags();
  if (ready.status === "attached") {
    // Remember the id of a scrape this tab started, so a reload can claim it back. The server can't
    // tell a reload from a second tab — both arrive as a bare `GET` — so this is the only evidence.
    if (profileOwned) scrapeClaim.claim(ready.job);
    if (!name && ready.url) name = profileNameFrom(ready.url) || ready.url;
    setStatus(`Reading ${label()}… ${ready.count || 0} clips so far`);
    // The page is watching a job now, and the controls have to say so. A page that came back to a
    // read on reload set `profileHandle` but never re-synced, so the button stayed on "Fetch clips"
    // and "Clear collection" stayed live while a scrape was quietly filling the grid.
    publishFlags();
  }

  const outcome = await scrape.promise;
  if (profileHandle === scrape) {
    profileHandle = null;
    profileOwned = false;
    // Back out of the claim: the scrape is over, and a stale id would only be a line of junk in
    // storage (job ids are UUIDs, so it could never be mistaken for a later one).
    if (ready.status === "attached") scrapeClaim.release(ready.job);
    publishFlags();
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
  publishFlags();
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
      grid.schedulePush();
    }
  } finally {
    // Only the current pump may hand the slot back — a cleared-and-restarted queue means an
    // older, aborted pump is unwinding and must not clobber the one that replaced it.
    if (generation === sizeGeneration) {
      sizePump = null;
      sizeWake = null;
      publishFlags();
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
  if (saveOwnsGrid()) return;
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
  if (!saveOwnsGrid() && !linkController && !profileHandle) setProgress(null);
}

/** Clips we have no video link for and haven't already been told are unavailable. */
const missingLinks = () => state.clips.filter((clip) => !clip.url && !clip.linkFailed);

// Chasing a thousand links takes minutes, and a clip you save before its link lands is a clip
// that fails. So the collection is frozen for the duration, exactly as it is during a save.
let linksFrozen = false;
function freezeForLinks() {
  if (linksFrozen) return;
  linksFrozen = true;
  // The flag is what freezes the cards, their checkboxes and ×, and select-all — the page's
  // subscriber is what turns it into DOM, and it also unlocks the filename panel and the buttons.
  publishFlags();
}

/**
 * Hands the page back. Callers clear `linkController` first: the published flags read it to decide
 * whether anything is still running, and a superseded pass never calls this at all.
 */
function thawLinks() {
  if (!linksFrozen) return;
  linksFrozen = false;
  // A save can overlap the pass and still be running, and it owns the freeze from then on — which
  // is automatic, since the page derives the freeze from `linksFrozen || saving`.
  publishFlags();
}

/**
 * Stops the link pass early. The links that have already arrived stay, so what's on screen is
 * exactly what can be saved — which is the reason stopping early is worth offering.
 */
function cancelLinkPass() {
  const controller = linkController;
  linkController = null;
  controller?.abort();
  publishFlags();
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
  grid.schedulePush();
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
  publishFlags();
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
        grid.schedulePush();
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
    if (current) publishFlags();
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
  grid.schedulePush();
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

    // A profile that failed has to say so. Dropping `error` makes every failure — rate limit, dead
    // profile, Medal being down — look like "@: 0", indistinguishable from a profile that simply has
    // nothing on it.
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
    publishFlags();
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
  // already-known clips looks like the button cleared their input, and re-fetching is already
  // prevented by the `known` filter above, so the rewrite only ever costs them their text.
  if (!parsed.profiles.length && !newClips.length) {
    setStatus(known.size ? "Nothing new to fetch." : "Paste some Medal links first.");
    return;
  }

  // A new fetch changes the grid, so the last batch's failures are no longer a meaningful set to
  // offer back.
  resetRetry();

  fetchController = new AbortController();
  const { signal } = fetchController;
  publishFlags();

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
      grid.schedulePush();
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
    grid.schedulePush();
  } catch (error) {
    if (error?.name === "AbortError") setStatus("Fetch cancelled.");
    else setStatus(`Fetch failed: ${error?.message || error}`);
  } finally {
    fetchController = null;
    publishFlags();
  }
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
  return {
    onFetchClicked,
    /** Picks up a scrape this tab started before it reloaded, or one another tab is running. */
    resumeScrape,
    /** Lets go of the scrape, stopping it on the server only when this page started it. */
    releaseScrape,
    probeClipSizes,
    resolveMissingLinks,
    missingLinks,
    /**
     * Aborts the in-page work as the page goes away, leaving its state alone.
     *
     * The scrape and the save are not touched: they run on the server's clock and the next load
     * re-attaches to them. Only the passes that die with the page are stopped here — and nothing is
     * reset, because a page parked in the back/forward cache comes back to the queue it had.
     */
    abortInFlight: () => {
      fetchController?.abort();
      linkController?.abort();
      sizeController?.abort();
    },
    /**
     * Stops everything the fetch side owns, for good.
     *
     * "Clear collection" needs this rather than `abortInFlight`: the grid is going away, so a probe
     * still in flight would write sizes into clip objects nothing is displaying, and a page must not
     * stay frozen behind a link pass for clips that no longer exist. The queue is emptied and the
     * generation bumped, which is what retires a pump that's still unwinding.
     */
    stopEverything: () => {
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
      publishFlags();
    },
  };
}
