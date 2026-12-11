// Reading clips onto the page: pasted links, profile scrapes, sizes and disguised links.
//
// Three buttons' worth of work sits behind "Fetch clips", and none of it finishes when the click
// does. A profile read runs as a server job so a refresh doesn't throw away four hundred clips; the
// sizes of a thousand clips are asked of the CDN in batches while the user is already looking at the
// list; and most of a profile's clips are ones Medal disguises, each costing a whole clip page to
// unlock, so those are chased in the background for minutes after the clips themselves appeared.
//
// So this module owns the page's *in-page* work — the metadata pass and the size pump — as distinct
// from the three server jobs it follows: ./profile.js, ./download.js and ./links.js are the asking
// half, and ../lib/job-poll.js is the loop. A scrape, a save and a link walk outlive the page; the
// two passes that remain die with it, which is exactly why the departure handlers in ../main.js stop
// those and nothing else.
//
// The three talk to each other constantly — a link landing feeds the size pump, the size pump holds
// its batch open while a link walk is still landing answers, the walk owns the progress bar the
// scrape was showing — so they live in one file rather than three. What they deliberately can't reach are
// the page's *controls*: the buttons, the status line, the progress bar. Those arrive as
// collaborators, the same way `createCollectionSync` takes its own, so the whole flow can be driven
// from a test with no page.
//
// The one thing it does *not* take is a callback per control. Whether a fetch is running, whether
// the size pump is draining, whether a save has the collection frozen — those used to be read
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
import { linkIsChasable } from "../../../shared/link-retry.js";
import { MAX_LINKS_PER_JOB, MAX_JOB_MS } from "../../../shared/link-walk-limits.js";
import { fetchClipInfo } from "./metadata.js";
import { probeSizes } from "./download.js";
import { startProfileFetch, watchRunningProfile } from "./profile.js";
import { startLinkFetch, watchRunningLinks } from "./links.js";
import { createJobClaim, ownsJob, SCRAPE_JOB_KEY, LINK_JOB_KEY } from "../lib/job-claim.js";

/**
 * The fetch side of the page: everything "Fetch clips" starts, and everything that has to be
 * stopped when the page goes away or the collection is cleared.
 *
 * Collaborators are the page's controls, which this module must not reach for itself:
 *   `store`             — the page's shared flags (see ../lib/store.js). This flow *writes*
 *                         `fetching` and `sizing`, and reads `saving` to know whether a save owns the
 *                         grid and the progress bar.
 *   `grid`              — the grid's write scheduler (see ./collection.js)
 *   `ui`                — the page's render controls (see ../ui/render.js): `setStatus`,
 *                         `setProgress`, `setClipSize`, `setClipUrl`, `setLinksWaiting`, `render`,
 *                         `resetPage`. They arrive as one object because they're one module's
 *                         exports and always travel together — the same reason `grid` and `store`
 *                         are single arguments.
 *   `resetRetry`        — drop the last batch's "Retry N failed" offer
 *   `linksBox`          — the textarea the links are pasted into
 *   `storage`           — sessionStorage: the job claims this tab carries across a reload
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
// Both of the page's busy flags belong to this flow. They're recomputed from the handles below —
// never tracked alongside them — because a flag that has to be remembered at every mutation is a
// flag that eventually gets forgotten at one. `publishFlags` is cheap and only notifies on a real
// change, so it's called wherever a handle changes rather than being rationed.
const saveOwnsGrid = () => store.get("saving");

function publishFlags() {
  store.set({
    fetching: !!profileHandle || !!fetchController,
    sizing: !!sizePump,
    // The link walk is deliberately *not* folded into `fetching`, and has no flag of its own. It runs
    // on the server's clock, so the page watching it is a viewer rather than a worker — and every
    // reader of `fetching` is asking "does this work die if the tab closes?", which for a walk it
    // doesn't. The one thing that does care that links are landing is the size pump, and it reads
    // `activeLinkPasses` directly rather than going through a flag.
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
// lib/job-claim.js for why the server can't answer that question for a bare `GET`.
const scrapeClaim = createJobClaim(storage, SCRAPE_JOB_KEY);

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
    const mine = ownsJob(ready, scrapeClaim.claimed());
    if (ready.status === "attached") scrapeClaim.release(ready.job);
    if (mine) handle.cancel();
    else handle.abandon();
  });
}
// Size probing needs a handle of its own: clearing the list, or starting another fetch, has to stop
// the old pump from writing sizes into clips that are no longer displayed.
let sizeController = null;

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
  // The bar runs for the whole fetch, not just the link walk: while we're still scraping we don't
  // know the total, so it slides on its own (indeterminate) under the live count.
  // A save owns the bar while it's running, and a link walk (which knows its total) owns it once
  // one is going, so the scrape only paints the bar when neither of those has claimed it.
  if (!saveOwnsGrid() && !linkHandle) setProgress("indeterminate", caption);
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
async function fetchProfile(url, at = "start") {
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
async function watchScrape(makeHandle, name = "", at = "start") {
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
  profileOwned = ownsJob(ready, scrapeClaim.claimed());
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
  // last link walk finishes.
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
      // sizes costs the same round trip as one for the whole batch. Once the last link walk has
      // finished, whatever is left is everything there is, so send it.
      while (activeLinkPasses && sizeQueue.length < SIZE_BATCH && !signal.aborted) {
        await waitForSizes(signal);
      }
      if (!sizeQueue.length || signal.aborted) break;
      const probed = sizeQueue.splice(0, SIZE_BATCH);
      await probeSizes(probed, setClipSize, signal);
      // Sizes are the grid's data too, so the server gets them. Only the clips this batch asked
      // about, and only the answers it got — the scheduler batches them, so a thousand clips sized
      // over a minute is a handful of writes rather than a thousand.
      grid.reportSizes(probed);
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
// clips are ones Medal disguises, and each of those costs a whole clip page to unlock. So the server
// hands those clips over without a video link, and the walk that fills them in runs on the server's
// clock too (see ../../../src/jobs/link-jobs.js) — the page asks for it, paints the answers as they
// land, and can be closed and reopened in the middle without costing a single extra clip page.
//
// That split is worth being precise about, because the page is not merely a viewer here. A *url* and a
// *refusal* are both data, and the job writes each one straight into the stored grid as it lands, so
// the page's copy of them is only ever a repaint. What the page does add is the consequence: a clip
// Medal refused has no url to size, so the page closes its size out and reports *that*, which is what
// stops the summary's "still counting" sign coming back on every reload.
const linkProgress = (fraction, text) => {
  // A save owns the bar while it's running; the link count would just fight it.
  if (saveOwnsGrid()) return;
  // The walk opens at 0 resolved, but a 0% determinate bar is an empty track that reads as "gone"
  // (it replaces the sliding bar the scrape was showing). Keep the sliding "working" style until
  // the first link actually lands, then fill by fraction. null still hides the bar outright.
  setProgress(fraction === 0 ? "indeterminate" : fraction, text);
};

/**
 * Retires the fetch bar once a phase ends, but only if nothing still needs it. The bar runs for
 * the whole fetch, so a link walk finishing while a scrape is still adding clips (or the reverse)
 * must not blank it — the surviving phase repaints it on its next event. A save owns the bar
 * outright, so it's left alone too.
 */
function retireFetchBar() {
  if (!saveOwnsGrid() && !linkHandle && !profileHandle) setProgress(null);
}

/**
 * Clips whose link is still owed a lookup.
 *
 * Not simply "no url and no refusal flag": a refusal is remembered with the time it was paid for, and
 * asking for a clip inside the wait costs a clip page the server would only refuse to spend (see
 * ../../../shared/link-retry.js). Filtering here rather than leaving it to the walk keeps the page's
 * own count honest — a clip the walk is going to skip is not a clip this page is waiting on, and
 * handing it over anyway would leave its card saying "getting link…" about an answer that never comes.
 */
const missingLinks = () => state.clips.filter((clip) => linkIsChasable(clip));

/**
 * The walk this page is watching, and whether it's this page's to stop.
 *
 * A walk outlives the tab that started it, so several pages can watch one: a second tab, or this tab
 * after a reload. Only the one that asked for it may cancel it — the others are viewers, and stopping
 * the walk would take it away from whoever is waiting on the links.
 */
let linkHandle = null;
let linkOwned = false;

// Which walk this *tab* started. The server can't answer that for a bare `GET` — a reload and a
// second tab arrive identically — so the claim is the only evidence. See lib/job-claim.js.
const linkClaim = createJobClaim(storage, LINK_JOB_KEY);

/**
 * The clip this answer is for, or null when the page isn't showing it.
 *
 * The walk answers with the link it was *given*, and a clip's link is the one thing about it that
 * never changes — but the page may have cleared the grid, or adopted a different one, since the
 * answer was asked for. A clip that isn't here any more is skipped rather than resurrected.
 */
function clipForLink(link) {
  const key = clipKey(link);
  if (!key) return null;
  return state.clips.find((clip) => clipKey(clip.link) === key) ?? null;
}

/**
 * Paints one answer onto its card.
 *
 * Three answers, three different things to do, and collapsing them is the bug this guards against:
 *
 *   a url  — the card's link goes quiet and the clip becomes worth sizing.
 *   `""`   — Medal was asked and refused. The card says so and names the time, the size is closed out,
 *            and the clip leaves `missingLinks()` until the wait in ../../../shared/link-retry.js runs
 *            out.
 *   `null` — nobody answered (the server was unreachable, or the walk was cancelled mid-clip). That
 *            says nothing about the clip, so it must stay savable and stay chaseable. The card drops
 *            its "getting link…" because no walk is on its way, but nothing else is concluded.
 */
function applyLinkAnswer(clip, url, at) {
  if (url === null) {
    setLinksWaiting([clip], false);
    return;
  }
  setClipUrl(clip, url, at);
  // A clip we're never going to link also has a size we're never going to learn, so close it out —
  // otherwise the summary keeps its "still counting" plus sign forever.
  if (url) probeClipSizes([clip]);
  else setClipSize(clip, 0);
}

/**
 * Draws a walk's answer: every verdict it holds, then the bar.
 *
 * `urls` is only what has arrived since this page last asked, so a page that has been watching pays
 * for the answers it hasn't seen; a page that reloaded is handed the whole list and repaints from
 * scratch. Either way the page must not conclude anything from what it *hasn't* been sent — which is
 * why the walk's own `failed`/`unanswered` counters drive the status line rather than a tally kept
 * here.
 */
function reportLinks(snapshot) {
  const answers = Array.isArray(snapshot.urls) ? snapshot.urls : [];
  const applied = [];
  for (const answer of answers) {
    if (!answer || typeof answer.link !== "string") continue;
    // A clip the walk left alone because the grid already holds a recent refusal says nothing new:
    // the page either already shows it as refused or isn't showing it at all, and drawing an "answer"
    // over it would be the page concluding something it wasn't told.
    if (answer.skipped) continue;
    const clip = clipForLink(answer.link);
    if (!clip) continue;
    applyLinkAnswer(clip, answer.url ?? null, answer.at);
    applied.push(clip);
  }

  // What a walk settles is grid state, and the page has to hand over the part the walk didn't write
  // itself: a clip Medal refused has no url to stamp, but it does now have a *closed-out* size, and
  // without that the summary keeps its "still counting" plus sign across every reload. The urls the
  // walk found are already in the stored grid — the job wrote them as it paid for them.
  if (applied.length) grid.reportSizes(applied);

  if (snapshot.running === false) return;
  // The bar only, never the status line: a walk can be running behind a scrape that is reporting its
  // own count, and two writers on one line is a line that flickers. What the walk couldn't do is
  // reported when it ends.
  const total = Number(snapshot.total) || 0;
  const done = Number(snapshot.done) || 0;
  linkProgress(total ? done / total : 0, `Getting clip links ${done}/${total}`);
}

/**
 * Called when the page stops following a walk: the bar goes, and the clips it was still working on
 * admit they aren't getting a link from it.
 *
 * They stay savable and stay in `missingLinks()`. A walk that finished has already written every url
 * it found into the stored grid, so the next load either shows them or asks the server to chase them
 * again — and a walk that was cancelled is a walk the user can start over.
 */
function releaseLinkWatch(message) {
  const handle = linkHandle;
  linkHandle = null;
  linkOwned = false;
  if (!handle) return;

  // Ownership is only knowable once `ready` has answered, because that's when the page learns whether
  // it started the walk or merely joined one. A release that races the start request therefore can't
  // decide synchronously: `linkOwned` is still false, and a walk this page *did* start looks
  // identical to one it only joined. Deciding on that guess would either strand an owned walk or stop
  // one the other tab is waiting on — so wait for the answer and act on the real ownership.
  Promise.resolve(handle.ready).then((ready) => {
    // Read ownership before dropping the claim, since a reconnecting owner is recognised by it.
    const mine = ownsJob(ready, linkClaim.claimed());
    if (ready.status === "attached") linkClaim.release(ready.job);
    if (mine) handle.cancel();
    else handle.abandon();
  });

  const stranded = missingLinks();
  setLinksWaiting(stranded, false);
  for (const clip of stranded) setClipSize(clip, 0);
  retireFetchBar();
  if (message) setStatus(message);
  // The clips this page gave up on are closed out as "no size", which is grid state worth keeping:
  // a reload would otherwise queue every one of them for a probe that can't answer.
  grid.reportSizes(stranded);
}

/**
 * Clears one clip's refusal so the next walk asks Medal for it again.
 *
 * A refusal is remembered for a day (see ../../../shared/link-retry.js) because a clip page costs
 * real bytes, but "Medal wouldn't give me this one" is sometimes wrong *for a while* rather than
 * forever — a re-encode, a lifted rate limit, a clip that was briefly broken. Waiting out the day is
 * the automatic answer; this is the manual one, and it's per clip rather than a global switch
 * because the alternative is a page that re-pays for every refusal it has ever been given.
 *
 * Only the mark goes. The clip itself is untouched, so its card, its tick and its place in the grid
 * all survive.
 *
 * `force` is what makes this more than a local edit. The walk decides whether a clip is worth a clip
 * page by reading the *stored* refusal, so a page that only cleared its own copy would watch the
 * server skip the clip anyway; the flag tells the server to clear its marks before that read.
 */
function askAgainLink(clip) {
  if (!clip || !clip.linkFailed) return;
  clip.linkFailed = false;
  clip.linkFailedAt = "";
  clip.linkWaiting = true;
  render();
  // The walk decides whether a clip is worth a clip page by reading the *stored* refusal, so the
  // server has to clear its own mark before that read — which is what `force` does. Clearing only the
  // page's copy would have the server skip the clip anyway.
  void resolveMissingLinks({ force: true });
}

/**
 * The sentence a finished walk owes the user, or "" when it owes none.
 *
 * Three endings have to be told apart, and the page used to only know about two of them:
 *
 *   clips Medal said no to, clips the walk never spoke about, and a walk that stopped because it ran
 *   into one of its own limits. The last is the one that matters most and is the easiest to lose: a
 *   walk that gave up at its cap has clips still missing a link, and reporting only the failures reads
 *   as "these are the bad ones" when the truth is "there are more, and I stopped looking".
 *
 * `skipped` is deliberately left out of the sentence. It counts clips the walk declined to re-ask
 * because the grid already holds a recent refusal, and the cards already say so — a status line
 * repeating "10 clips were already known to be unavailable" over ten cards that each read "refused,
 * last tried this morning" is noise.
 */
function linkWalkNotes(outcome) {
  const notes = [];
  const failed = Number(outcome?.failed) || 0;
  const unanswered = Number(outcome?.unanswered) || 0;
  if (failed) notes.push(`${failed} clip${failed === 1 ? "" : "s"} couldn\u2019t be read`);
  if (unanswered) notes.push(`${unanswered} clip${unanswered === 1 ? "" : "s"} didn\u2019t get an answer`);
  if (outcome?.stopped === "count") {
    notes.push(`the lookup stopped at its ${MAX_LINKS_PER_JOB.toLocaleString("en-US")}-clip limit`);
  } else if (outcome?.stopped === "time") {
    notes.push(`the lookup stopped after its ${MAX_JOB_MS / 60_000}-minute limit`);
  }
  return notes.length ? `${notes.join(", and ")}.` : "";
}

/**
 * Asks the server to walk the links this page is missing, and follows the walk.
 *
 * Fired and forgotten: the fetch that produced the clips has already reported, and the cards fill in
 * behind it. A walk is already running more often than not — a reload, a second tab, the tail of a
 * profile fetch — and the server appends this page's clips to it rather than starting a second walk
 * over the same clip pages, so calling this twice is free.
 *
 * `force` says "these are clips Medal has already refused, and the user wants them asked again",
 * which the server needs to know before it consults its own copy of the refusal (see `askAgainLink`).
 */
function resolveMissingLinks({ force = false } = {}) {
  const targets = missingLinks();
  if (!targets.length) {
    // Nothing to chase: if a scrape had left the bar up, this is the phase that would have taken it
    // over, so retire it here rather than stranding an indeterminate bar with no owner.
    retireFetchBar();
    return;
  }

  const links = targets.map((clip) => clip.link);

  // Already watching one: hand it the new clips rather than starting a second walk. The server
  // appends the ones it hasn't queued and answers with the same job, so a second fetch, or an
  // adoption that brought in clips from a sibling tab, costs one small request and no extra clip
  // pages. The watch already installed reports the answers and cleans up when the walk ends.
  //
  // A forced re-ask goes through the same request: the server clears its marks and then appends, and
  // a clip the walk has already queued this time round is one it is still working on, so there is
  // nothing to re-pay for.
  if (linkHandle) {
    void linkHandle.append(links, { force });
    return linkHandle.promise;
  }

  const handle = startLinkFetch(links, { onSnapshot: reportLinks, force });
  linkHandle = handle;
  publishFlags();

  // The walk is running now, and the size pump should keep its batch open: links are landing, so a
  // size request that went out now would be asking about one clip instead of the hundred after it.
  activeLinkPasses++;

  void handle.ready.then((ready) => {
    if (linkHandle !== handle) return;
    linkOwned = ownsJob(ready, linkClaim.claimed());
    if (ready.status !== "attached") {
      // Nothing to follow — the server had nothing to do, or wouldn't answer. Either way this page
      // isn't watching anything, and the flags have to say so.
      linkHandle = null;
      publishFlags();
      retireFetchBar();
      if (ready.message) setStatus(ready.message);
      return;
    }
    // Remember the id of a walk this tab started, so a reload can claim it back.
    if (linkOwned) linkClaim.claim(ready.job);
  });

  return handle.promise.then((outcome) => {
    activeLinkPasses--;
    wakeSizePump();
    if (linkHandle !== handle) return outcome;
    linkHandle = null;
    linkOwned = false;
    linkClaim.release(handle.jobId());
    publishFlags();
    retireFetchBar();

    // Three different endings: clips Medal said no to, clips the walk never spoke about, and a walk
    // that stopped at its own limit. The last group is still on the page and still savable, so it must
    // not read as a loss — and it must not read as the whole job either.
    const notes = linkWalkNotes(outcome);
    if (notes) setStatus(notes);
    return outcome;
  });
}

/**
 * Picks up a walk this tab started before it reloaded, or one another tab is running.
 *
 * The claim is what tells the two apart: with an id, this page asks for *that* walk, and its Cancel
 * button is live; without one it asks blind, which is the documented way to browse whatever is
 * running — and `ownsJob` then declines to let it be cancelled.
 */
function resumeLinks() {
  // A page that is already watching one — a fetch started it while the boot resume was still waiting
  // on the collection — has the walk it needs, and a second watch would give the page two bars.
  if (linkHandle) return linkHandle.promise;

  const claimed = linkClaim.claimed();
  const handle = watchRunningLinks({ job: claimed, onSnapshot: reportLinks });
  linkHandle = handle;
  publishFlags();
  // Links are landing, so the size pump should keep its batch open rather than send a request per
  // clip — the same reason a fresh request above holds it.
  activeLinkPasses++;

  void handle.ready.then((ready) => {
    if (linkHandle !== handle) return;
    linkOwned = ownsJob(ready, claimed);
    if (ready.status !== "attached" || ready.running === false) {
      // Nothing to follow, which is the ordinary case on load and not worth a word.
      linkHandle = null;
      publishFlags();
      return;
    }
    if (linkOwned) linkClaim.claim(ready.job);
    // A walk this page walked into rather than started. The bar says it on its own, but only once the
    // first answer lands — and on a big profile that can be a minute of an apparently idle page. The
    // line is worth it here in a way it isn't for a walk this page asked for: a page that has just
    // reopened has no idea the server is still working, and without this it looks like a grid that
    // stopped filling in.
    //
    // Skipped while a profile read is also running, because that read is reporting its own count on
    // the same line and two writers on one line is a line that flickers — the same reason the walk
    // itself only ever draws the bar.
    if (!profileHandle && !fetchController) {
      setStatus(linkOwned ? "Getting clip links\u2026" : "Link lookup already running\u2026");
    }
  });

  return handle.promise.then((outcome) => {
    activeLinkPasses--;
    wakeSizePump();
    if (linkHandle !== handle) return outcome;
    linkHandle = null;
    linkOwned = false;
    linkClaim.release(handle.jobId());
    publishFlags();
    retireFetchBar();
    // The same three endings a started walk reports. A page that reloaded mid-walk is exactly the page
    // that would otherwise never learn what the walk found while it was away.
    const notes = linkWalkNotes(outcome);
    if (notes) setStatus(notes);
    return outcome;
  });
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
function addClips(clips, at = "start") {
  const known = new Set(state.clips.map((clip) => clipKey(clip.link)));
  const fresh = clips.filter((clip) => (clip.url || clip.needsUrl) && !known.has(clipKey(clip.link)));
  if (!fresh.length) return [];

  // Fresh clips are ticked by default; the user can untick any of them to leave it out of a save.
  for (const clip of fresh) clip.selected = clip.selected !== false;
  state.clips = at === "start" ? [...fresh, ...state.clips] : [...state.clips, ...fresh];
  // Every path that puts clips on the page comes through here — a paste, a profile scrape's live
  // pages, and a page that re-attached to a scrape mid-flight — so this is the one place that has to
  // tell the server about them. The server dedupes by clip, so a scrape that streams the same clip
  // twice, or a second tab watching the same scrape, can't produce a second card.
  grid.addClips(fresh, at);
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
async function fetchProfiles(profiles, at = "start") {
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
  if (profileHandle || fetchController || linkHandle) {
    // Only a scrape this page started can actually be stopped; on one it merely joined, the button
    // detaches and the other page keeps its read.
    const joinedOnly = !!profileHandle && !profileOwned;
    const hadOwnWork = !!fetchController || (!!linkHandle && linkOwned);
    releaseScrape();
    fetchController?.abort();
    // A walk this page only joined is left running — its urls are landing in the stored grid whether
    // or not this tab is still looking at them, and another tab may be waiting on them.
    if (linkHandle) releaseLinkWatch("Stopped following that link fetch — it's still running on the server.");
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
    const profileResult = await fetchProfiles(parsed.profiles);
    notes.push(...profileResult.notes);
    added += profileResult.added;

    // Cancelled means cancelled — including a profile-only paste, where nothing downstream would
    // otherwise notice. Without this the tail below runs anyway: it starts a fresh link walk, which
    // takes the progress bar back from the message the cancel just wrote and replaces "Stopped
    // reading @name." with "Getting clip links…", so the cancel looks like it did nothing. The
    // report still goes out, because what the user did was stop something and they're owed to know
    // it stopped.
    if (signal.aborted) {
      resetPage();
      render();
      setStatus(notes.join(" ") || "Fetch cancelled.");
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
 * browse whatever is running — and `ownsJob` then declines to let it be cancelled.
 */
async function resumeScrape() {
  let watched;
  try {
    watched = await watchScrape(
      (onSnapshot) => watchRunningProfile({ onSnapshot, job: scrapeClaim.claimed() }),
      "",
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
    /** Picks up a link walk this tab started before it reloaded, or one another tab is running. */
    resumeLinks,
    /** Lets go of the scrape, stopping it on the server only when this page started it. */
    releaseScrape,
    probeClipSizes,
    resolveMissingLinks,
    missingLinks,
    /** Clears one clip's refusal and asks Medal for its link again (see `askAgainLink`). */
    askAgainLink,
    /**
     * Aborts the in-page work as the page goes away, leaving its state alone.
     *
     * The scrape, the save and the link walk are not touched: they run on the server's clock and the
     * next load re-attaches to them. Only the passes that die with the page are stopped here — and
     * nothing is reset, because a page parked in the back/forward cache comes back to the queue it
     * had.
     */
    abortInFlight: () => {
      fetchController?.abort();
      sizeController?.abort();
    },
    /**
     * Stops everything the fetch side owns, for good.
     *
     * "Clear collection" needs this rather than `abortInFlight`: the grid is going away, so a probe
     * still in flight would write sizes into clip objects nothing is displaying, and a page must not
     * keep drawing a walk's progress bar for clips that no longer exist. The queue is emptied and the
     * generation bumped, which is what retires a pump that's still unwinding.
     */
    stopEverything: () => {
      releaseScrape();
      fetchController?.abort();
      // The walk is stopped rather than merely unwatched: its clips are about to be deleted, and a
      // walk that carries on is spending clip pages on a grid that no longer exists. A walk this page
      // only joined is left to the tab that asked for it.
      releaseLinkWatch();
      activeLinkPasses = 0;
      sizeController?.abort();
      sizeController = null;
      sizeQueue = [];
      sizeGeneration++;
      sizePump = null;
      publishFlags();
    },
  };
}
