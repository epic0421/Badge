// Reading clips onto the page: pasted links, profile scrapes, sizes and disguised links.
//
// Three buttons' worth of work sits behind "Fetch clips", and none of it finishes when the click
// does. A profile read runs as a server job so a refresh doesn't throw away four hundred clips; the
// sizes of a thousand clips are asked of the CDN by a server job for the same reason; and most of a
// profile's clips are ones Medal disguises, each costing a whole clip page to unlock, so those are
// chased by a third server job, for minutes after the clips themselves appeared.
//
// So this module owns the page's *following* of four server jobs — ./profile.js, ./download.js,
// ./links.js, ./lookup.js and ./sizes.js are the asking half, and ../lib/job-poll.js is the loop —
// plus the one thing that genuinely is the page's: deciding what to do with each answer. A scrape, a
// save, a link walk, a paste lookup and a size pass all outlive the page, which is why the departure
// handlers in ../main.js stop nothing but this page's polls.
//
// The three talk to each other constantly — a link landing feeds the size pump, the size pump holds
// its batch open while a link walk is still landing answers, the walk owns the progress bar the
// scrape was showing — so they live in one file rather than three. What they deliberately can't reach are
// the page's *controls*: the buttons, the status line, the progress bar. Those arrive as
// collaborators, the same way `createQueueSync` takes its own, so the whole flow can be driven
// from a test with no page.
//
// The one thing it does *not* take is a callback per control. Whether a fetch is running, whether
// the size pump is draining, whether a save has the queue frozen — those used to be read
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
import { insertAt } from "../../../shared/grid-insert.js";
import { linkIsChasable } from "../../../shared/link-retry.js";
import { MAX_LINKS_PER_JOB, MAX_JOB_MS } from "../../../shared/link-walk-limits.js";
import { MAX_CARDS } from "../../../shared/queue-limit.js";
import { clipFromCard } from "./download.js";
import { startProfileFetch, watchRunningProfile } from "./profile.js";
import { startLinkFetch, watchRunningLinks } from "./links.js";
import { startLookup, watchRunningLookup } from "./lookup.js";
import { startSizePass } from "./sizes.js";
import { createJobClaim, ownsJob, SCRAPE_JOB_KEY, LINK_JOB_KEY, LOOKUP_JOB_KEY } from "../lib/job-claim.js";

/**
 * The fetch side of the page: everything "Fetch clips" starts, and everything that has to be
 * stopped when the page goes away or the queue is cleared.
 *
 * Collaborators are the page's controls, which this module must not reach for itself:
 *   `store`             — the page's shared flags (see ../lib/store.js). This flow *writes*
 *                         `fetching`, and reads `saving` to know whether a save owns the grid and the
 *                         progress bar.
 *   `grid`              — the grid's write scheduler (see ./queue.js)
 *   `ui`                — the page's render controls (see ../ui/render.js): `setStatus`,
 *                         `setProgress`, `setClipSize`, `setClipUrl`, `setLinksWaiting`, `render`,
 *                         `resetPage`. They arrive as one object because they're one module's
 *                         exports and always travel together — the same reason `grid` and `store`
 *                         are single arguments.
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
  revealGrid = () => {},
} = ui;

// ---- The page's flags ----
//
// The flow's busy flag belongs to this module. It's recomputed from the handles below — never tracked
// alongside them — because a flag that has to be remembered at every mutation is a flag that
// eventually gets forgotten at one. `publishFlags` is cheap and only notifies on a real change, so
// it's called wherever a handle changes rather than being rationed.
const saveOwnsGrid = () => store.get("saving");

function publishFlags() {
  store.set({
    // Both handles are gated on their own `*Live` flag for the reason `linkLive` was invented for,
    // spelled out beside it below: a boot-time resume installs a handle in order to *ask* the server
    // whether a job of that kind is running, and the ordinary answer is "no". A `fetching` raised on
    // the handle alone therefore took the Download button out of the bar on every single reload and
    // put it back a frame later, which resized the bar's controls column and moved everything beside
    // it. `fetchInFlight` still covers a fetch the user actually started, from the click to the end.
    fetching: (!!profileHandle && profileLive) || (!!lookupHandle && lookupLive) || fetchInFlight,
    // The link walk is deliberately *not* folded into `fetching`. That flag answers "does this work
    // die if the tab closes?", and a walk doesn't — it runs on the server's clock, and every reader of
    // `fetching` locks something on the strength of that answer. Folding it in would have "Clear queue"
    // refuse a queue whose walk it is about to cancel anyway.
    //
    // So the walk gets a flag of its own, and it says something narrower: this page is following a
    // walk, so the add side of the page is not where the next decision belongs. It waits on `linkLive`
    // rather than the handle alone because a watch is installed before the server has answered, and on
    // a reload the ordinary answer is "nothing is running" — a lock on the handle would grey out the
    // links box on every load. The flag flips only once a snapshot confirms a walk is really there.
    linkWalking: !!linkHandle && linkLive,
  });
}

// ---- Fetching ----

// True while this page is working through one Fetch click — profiles, then the pasted-link lookup.
// Neither handle covers the gap between them, and the flag is what keeps "Clear queue" disabled
// and the grid from being re-adopted underneath a fetch that's halfway through.
let fetchInFlight = false;
// Set by the Cancel button. The fetch's own sequence checks it at each phase boundary, because a
// profile-only paste has nothing downstream that would otherwise notice the click at all.
let fetchCancelled = false;
let profileHandle = null;
// Whether the server has confirmed the scrape behind `profileHandle`. A handle says this page asked;
// this says the server agreed there's something to wait for. See `linkLive` below for why the two can't
// be the same thing — and why `publishFlags` refuses to lock the bar on the handle alone.
let profileLive = false;
// Whether the scrape behind `profileHandle` is this page's to stop. A scrape runs on the server's
// clock, so several pages can watch one at a time: a second tab, or this tab after a reload. Only
// the one that asked for it may cancel it — the others are viewers, and stopping the read would
// take it away from whoever is actually waiting on it.
let profileOwned = false;
// True from the moment the queue the page was writing into is emptied, until the page starts a fetch
// or re-attaches to a job afresh.
//
// `releaseScrape` and `releaseLookup` can only decide what to do with a job once `ready` has answered,
// and an answer that had already landed is queued to run *before* that decision. So the handles alone
// can't stop a read from putting back the clips a "Clear queue" just deleted: the snapshot that was
// already on its way still arrives, and this page draws it. This flag is what makes it land nowhere.
//
// It's set for a clear this tab pressed *and* for one a sibling pressed, because a scrape's clips only
// ever reach the grid through a page — the tab that started the read may not be the one that cleared.
let queueDropped = false;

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
  profileLive = false;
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
  //
  // The caption doesn't repeat the count above it — it explains the bar. A sliding bar over a queue
  // that is visibly filling is the one thing on this screen that looks like a stall, and it isn't:
  // Medal's feed has no length, so there's nothing to measure against until the last page answers.
  // Saying that is worth more here than restating a number the line above already carries.
  // A save owns the bar while it's running, and a link walk (which knows its total) owns it once
  // one is going, so the scrape only paints the bar when neither of those has claimed it.
  if (!saveOwnsGrid() && !linkHandle) {
    setProgress("indeterminate", "Medal's pages are still arriving — a profile's feed has no length, so there's no total to fill against yet");
  }
}

/**
 * Scrapes one profile as a server-side job, dropping each page of clips into the queue the
 * moment it lands.
 *
 * It runs as a job so the clips stream in and the queue fills up live, rather than appearing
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
  // the slots they occupy without disturbing anything else that's in the queue.
  const keys = new Set();
  // A page that joined a scrape it didn't start has no url of its own, but the snapshot carries the
  // one the scrape is reading — and it arrives before the `ready` continuation below runs.
  const label = () => (name ? `@${name}` : "that profile");

  const record = (snapshot) => {
    // A "Clear queue" this tab pressed, or one a sibling pressed while this page was following the
    // read: the grid these clips belong to has gone, and drawing them would put back what the user
    // just deleted. See `queueDropped`.
    if (queueDropped) return;
    if (!name && snapshot.url) name = profileNameFrom(snapshot.url) || name || snapshot.url;
    // A running answer carries only the clips this page hasn't been sent yet; a finished one carries
    // the whole sorted list. Either way the queue grows in front of the user, and `addClips`
    // dedupes away anything already on the grid — which matters, because the answer that started the
    // watch and the poller's first answer can overlap.
    const incoming = snapshot.running === false ? snapshot.clips : snapshot.newClips;
    if (Array.isArray(incoming) && incoming.length) {
      // The scrape's id travels with the clips so the server can refuse them if its queue was emptied
      // while this write was on the wire — see `isDiscardedJob` in src/jobs/profile-jobs.js.
      for (const clip of addClips(incoming, at, snapshot.job)) keys.add(clipKey(clip.link));
      // The queue is growing in front of the user, so the grid has to follow it.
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
  // handle, and a page that looks busy while nothing is running declines to adopt its own queue
  // — which is exactly how a refresh came back empty.
  if (ready.status !== "attached" && profileHandle === scrape) profileHandle = null;
  // The server's answer, not the request, is what makes this a read the page has to lock around.
  profileLive = ready.status === "attached" && ready.running !== false;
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
    // and "Clear queue" stayed live while a scrape was quietly filling the grid.
    publishFlags();
  }

  const outcome = await scrape.promise;
  if (profileHandle === scrape) {
    profileHandle = null;
    profileLive = false;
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
// A clip's file size isn't in Medal's API at all — it has to be asked of the CDN — so it's a second
// job that runs after the clips themselves are known. Clips are measured as their links land and the
// server drains the grid a clip at a time, so the totals start climbing within seconds of a profile
// appearing rather than after every one of a thousand links has resolved.
//
// The page no longer keeps a queue. It asks the server for a pass, and the server answers for the
// whole grid — which is what lets a tab that closes mid-probe leave the rest of the grid still owed
// and the next tab (or none at all) finish it.
//
// The pass this page is following, if any. It's a viewer's handle: a size pass is not something the
// user asked for by name, so the page can stop watching one but never stop one.
let sizeHandle = null;

/**
 * Asks the server to measure these clips, and follows the pass.
 *
 * `clips` is a narrow set — the handful whose links just landed — and only their links go over the
 * wire. Anything the grid already has a size for is left out by the server, and anything the pass
 * already queued is left out too, so calling this twice is free.
 */
function probeClipSizes(clips) {
  const links = (Array.isArray(clips) ? clips : []).filter((clip) => clip?.url).map((clip) => clip.link);
  if (!links.length) return;

  // Already following one: hand it the new clips rather than starting a second pass over the clips
  // the first is already probing. The server appends the ones it hasn't queued and answers with the
  // same job, so a link that lands mid-pass costs one small request and no extra CDN answers.
  if (sizeHandle) {
    void sizeHandle.append(links);
    return;
  }
  startSizePassFor(links);
}

/**
 * Asks the server to measure everything the grid still owes, and follows the pass.
 *
 * This is the one a page calls after it has drawn a grid — a reload, an adoption, a resumed batch. It
 * deliberately names no clips: the server knows which cards still owe a size, and a page that has just
 * read the grid back is in no position to say. Sending the whole grid's links instead would be a
 * multi-megabyte request to ask a question the server can answer for free.
 */
function probeAllSizes() {
  if (sizeHandle) {
    // A pass is already running. Re-asking with no links makes the server re-scan the grid for cards
    // that became owed after it queued its targets, which is exactly the case worth covering.
    void sizeHandle.append(null);
    return;
  }
  startSizePassFor(null);
}

function startSizePassFor(links) {
  const handle = startSizePass({ links, onSnapshot: reportSizePass });
  sizeHandle = handle;
  void handle.promise.then(() => {
    if (sizeHandle !== handle) return;
    sizeHandle = null;
  });
}

/**
 * Paints a pass's answers onto the cards it measured.
 *
 * `sizes` is only what has arrived since this page last asked, so a page that has been watching pays
 * for the answers it hasn't seen; a page that reloaded is handed the whole list and repaints from
 * scratch. A clip the page isn't showing is skipped rather than resurrected.
 */
function reportSizePass(snapshot) {
  const answers = Array.isArray(snapshot?.sizes) ? snapshot.sizes : [];
  if (!answers.length) return;

  let painted = false;
  for (const answer of answers) {
    if (!answer || typeof answer.link !== "string") continue;
    const clip = clipForLink(answer.link);
    if (!clip) continue;
    // `probed: false` means the CDN never stated a size, so the clip stays owed: closing it out at 0
    // would drop the "calculating" hint and the server would never ask again either.
    setClipSize(clip, Number(answer.size) || 0, answer.probed !== false);
    painted = true;
  }
  // The sizes are already the server's — the job stamped them as it measured them — so there's nothing
  // to write back. A card whose size just appeared is worth a repaint of the summary, which
  // `setClipSize` does on its own.
  if (painted) render();
}

// ---- Pasted links ----
//
// A paste of clip links has to be scraped before it's a queue, and each link costs a Medal
// request, so a big one takes minutes. It used to happen inside the page: `POST /metadata` streamed
// records back and the page drew them, which meant a reload threw away every lookup already paid for
// and started buying the same pages again. It now runs on the server's clock
// (../../../src/jobs/lookup-jobs.js), and like the link walk it writes what it earns into the stored
// grid the moment it learns it.
//
// So the page's half is a repaint. It draws the cards the job echoes, in the order the job placed
// them, and never sends them back — which is the difference from a profile scrape, whose clips the
// page *does* add: a scrape's clips are the page's to place, while a lookup's are already placed.
let lookupHandle = null;
// Whether the server has confirmed the lookup behind `lookupHandle`. See `profileLive` above.
let lookupLive = false;
let lookupOwned = false;

// Which lookup this *tab* started, so a reload can claim it back and a second tab can't. See
// lib/job-claim.js for why the server can't answer that question for a bare `GET`.
const lookupClaim = createJobClaim(storage, LOOKUP_JOB_KEY);

/**
 * Draws the cards a lookup has just put on the grid, in the order it put them there.
 *
 * `cursor` is the last card this lookup placed, as a link, and it's what keeps a long paste in paste
 * order: the paste lands in runs as the scrapes come back, and each run goes *behind* the last card of
 * the run before it. Adding every run at the top instead would put the whole paste in reverse, handful
 * by handful. The server applies the same rule to its own grid (see `insertAt` in
 * ../../../shared/grid-insert.js), which is what keeps the tiles still as the paste arrives.
 *
 * Returns the new cursor alongside how many cards this page drew, which is not the same as how many
 * the lookup added: a page that joined another tab's lookup is told those clips are duplicates, and a
 * page that reloaded finds them already on the grid it just adopted.
 */
function adoptLookupCards(records, cursor) {
  const known = new Set(state.clips.map((clip) => clipKey(clip.link)));
  const fresh = [];
  for (const record of Array.isArray(records) ? records : []) {
    // A refusal carries no card (there's nothing to draw), and a duplicate is a clip this page is
    // already drawing. Both still advance the job's own counts, which is why they're reported at all.
    if (!record?.clip) continue;
    const clip = clipFromCard(record.clip);
    const key = clipKey(clip.link);
    if (!key || known.has(key)) continue;
    known.add(key);
    fresh.push(clip);
  }
  if (!fresh.length) return { added: 0, cursor };

  state.clips = insertAt(state.clips, (clip) => clipKey(clip.link), fresh, { at: "start", after: cursor });
  // A paste's clips arrive with their video link already in hand, so they can be sized straight away
  // rather than waiting for the pass at the end of the fetch. The server folds them into the pass
  // already running, so a long paste costs one growing queue rather than one pass per handful.
  probeClipSizes(fresh);
  return { added: fresh.length, cursor: fresh[fresh.length - 1].link };
}

/**
 * The phrases a finished lookup owes the user beyond its headline count.
 *
 * `dropped` and `stopped === "count"` are different sentences and have to stay apart: one is the grid
 * refusing to grow past its cap, the other is the lookup declining to scrape the rest of a paste that
 * would never have fitted anyway. Collapsing them tells the user to delete clips when deleting clips
 * wouldn't have bought anything.
 */
/**
 * Joins the notes into readable sentences.
 *
 * Each one is a clause, not a sentence, so joining them with a bare space produced a run-on the eye
 * can't parse ("3 links couldn't be read stopped following that lookup"). A note that already ends in
 * punctuation is left alone, so the ones that carry their own full stop don't get a second one.
 */
function joinNotes(notes) {
  return notes
    .map((note) => (/[.!?…]$/.test(note) ? note : `${note}.`))
    .join(" ");
}

function lookupNotes(outcome) {
  const notes = [];
  const failed = Number(outcome?.failed) || 0;
  const dropped = Number(outcome?.dropped) || 0;
  if (failed) notes.push(`${failed} link${failed === 1 ? "" : "s"} couldn't be read`);
  if (dropped) {
    notes.push(`${dropped} couldn't be added — your queue is over ${MAX_CARDS.toLocaleString("en-US")} clips`);
  }
  if (outcome?.stopped === "count") {
    notes.push(`the lookup stopped at its ${MAX_CARDS.toLocaleString("en-US")}-link limit`);
  } else if (outcome?.stopped === "time") {
    notes.push(`the lookup stopped after its ${MAX_JOB_MS / 60_000}-minute limit`);
  }
  return notes;
}

/**
 * Follows one lookup to the end, from whichever side of it this page is on.
 *
 * `makeHandle` starts one (`startLookup`) or joins the one already running (`watchRunningLookup`);
 * everything after that is the same job, so it's the same code — draw the cards as they land, keep the
 * count in the status line climbing, and hand back what the lookup ended with.
 */
async function followLookup(makeHandle) {
  // The last card this lookup drew, as a link — the cursor the next handful goes behind (see
  // `adoptLookupCards`).
  let cursor = "";

  const record = (snapshot) => {
    // See the same guard in `watchScrape`: a lookup's cards are drawn straight onto the page, so a
    // snapshot that lands after a "Clear queue" would redraw clips the user just deleted. (The job
    // itself has already been told to throw its answers away — this is the page's half.)
    if (queueDropped) return;
    const adopted = adoptLookupCards(snapshot.clips, cursor);
    cursor = adopted.cursor;
    // The queue is growing in front of the user, so the grid has to follow it.
    if (adopted.added) render();
    if (snapshot.running === false) return;
    // The line only, never the bar: a scrape or a walk that's also running owns the bar and knows its
    // own total, and a lookup's progress is the cards appearing rather than a bar moving.
    const total = Number(snapshot.total) || 0;
    const done = Number(snapshot.done) || 0;
    setStatus(`Looking up links ${done} of ${total} · running on the server, safe to close this tab`);
  };

  const lookup = makeHandle(record);
  lookupHandle = lookup;
  publishFlags();

  const ready = await lookup.ready;
  // A probe that found nothing running must not leave its handle behind: `isFetching()` reads the
  // handle, and a page that looks busy while nothing is running declines to adopt its own queue.
  if (ready.status !== "attached" && lookupHandle === lookup) lookupHandle = null;
  // The server's answer, not the request, is what makes this a lookup the page has to lock around.
  lookupLive = ready.status === "attached" && ready.running !== false;
  lookupOwned = ownsJob(ready, lookupClaim.claimed());
  publishFlags();
  if (ready.status === "attached" && lookupOwned) lookupClaim.claim(ready.job);

  const outcome = await lookup.promise;
  if (lookupHandle === lookup) {
    lookupHandle = null;
    lookupLive = false;
    lookupOwned = false;
    if (ready.status === "attached") lookupClaim.release(ready.job);
    publishFlags();
  }
  return { outcome, ready };
}

/**
 * Lets go of the lookup this page is following — and stops it on the server only when this page
 * started it. A page that merely joined another tab's lookup stops following it instead, because the
 * other tab is the one waiting on the result.
 */
function releaseLookup(message) {
  const handle = lookupHandle;
  lookupHandle = null;
  lookupLive = false;
  lookupOwned = false;
  if (!handle) return;

  // Ownership is only knowable once `ready` has answered, because that's when the page learns whether
  // it started the lookup or merely joined one. A release that races the start request therefore can't
  // decide synchronously — so wait for the answer and act on the real ownership. Same reasoning as
  // `releaseLinkWatch`.
  Promise.resolve(handle.ready).then((ready) => {
    const mine = ownsJob(ready, lookupClaim.claimed());
    if (ready.status === "attached") lookupClaim.release(ready.job);
    if (mine) handle.cancel();
    else handle.abandon();
  });

  if (message) setStatus(message);
}

/**
 * Picks up a lookup this tab started before it reloaded, or one another tab is running.
 *
 * Worth doing on every load: a paste that was scraped while this tab was shut is a paste whose clips
 * are sitting on the server's grid, and the only way the page learns the lookup finished — or that it
 * stopped at a limit, or that half the links couldn't be read — is by asking about it once.
 */
async function resumeLookup() {
  // A page that started a lookup while the boot resume was still waiting on the queue already has
  // the watch it needs, and a second one would draw the same cards twice.
  if (lookupHandle) return;

  const claimed = lookupClaim.claimed();
  const { outcome, ready } = await followLookup((onSnapshot) => watchRunningLookup({ job: claimed, onSnapshot }));
  // Nothing to report: the server had no lookup for this tab, which is the ordinary case on load. A
  // watch that ended `gone`, `lost` or `detached` says nothing about the lookup either — the job is on
  // the server's clock and is probably fine — so only a snapshot that closed it out is worth a word.
  if (ready.status !== "attached" || outcome.status !== "finished") return;

  resetPage();
  render();
  const added = Number(outcome.added) || 0;
  // No `revealGrid()` here, unlike in `onFetchClicked`: this is the boot-time pickup, and a page that
  // scrolls itself down to a grid the moment it opens is a page that stole the view from someone who
  // only wanted to look at what's already there.
  const notes = lookupNotes(outcome);
  if (outcome.cancelled) {
    setStatus(`Stopped looking up those links — ${added} clip${added === 1 ? "" : "s"} added. ${joinNotes(notes)}`.trim());
    return;
  }
  // "Added N" leads, because that's the thing the user did — and it's the job's own count rather than a
  // tally of the cards this page happened to be sent, because a page that reloaded mid-lookup has no
  // memory of the ones it missed. Anything else goes after it as its own sentence.
  const summary = added
    ? `Added ${added} clip${added === 1 ? "" : "s"} to your queue.`
    : notes.length
      ? ""
      : "Nothing new to add — those clips are already in your queue.";
  setStatus([summary, joinNotes(notes)].filter(Boolean).join(" "));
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
// Whether the watch behind `linkHandle` has been *confirmed* to be a walk that's running.
//
// A watch is installed before the server has answered, and on a reload the ordinary answer is "nothing
// is running" — so a page lock derived from the handle alone would flash a cancelled-looking bar and a
// greyed-out links box on every single load. The handle says this page asked; this says the server
// agreed there's something to wait for.
let linkLive = false;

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
  // The bar's caption spells the numbers out rather than writing them as `40/210`: it sits under a
  // sentence about a profile read, and two different shorthand counts in one place is a puzzle.
  linkProgress(total ? done / total : 0, `Looking up clip links ${done} of ${total} · running on the server, safe to close this tab`);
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
  linkLive = false;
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
 * Stops everything the fetch side owns, for good.
 *
 * "Clear queue" needs this rather than `abortInFlight`: the grid is going away, so a walk that
 * carries on is spending clip pages on clips that no longer exist, and a page must not keep drawing a
 * job's progress bar for a grid it isn't showing.
 *
 * A job this page only joined is left to the tab that asked for it — and in any case the server stops
 * them all itself when the grid is cleared, because that's the only place that knows the grid is gone
 * for every tab at once.
 */
function stopEverything() {
  releaseScrape();
  releaseLookup();
  releaseLinkWatch();
  if (sizeHandle) {
    sizeHandle.abandon();
    sizeHandle = null;
  }
  publishFlags();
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
    // The server has confirmed the walk, so the page can say so too: this is the point the bar's
    // "Cancel lookup" and the locked links box appear.
    linkLive = ready.running !== false;
    publishFlags();
    // Remember the id of a walk this tab started, so a reload can claim it back.
    if (linkOwned) linkClaim.claim(ready.job);
  });

  return handle.promise.then((outcome) => {
    if (linkHandle !== handle) return outcome;
    linkHandle = null;
    linkOwned = false;
    linkLive = false;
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
  // on the queue — has the walk it needs, and a second watch would give the page two bars.
  if (linkHandle) return linkHandle.promise;

  const claimed = linkClaim.claimed();
  const handle = watchRunningLinks({ job: claimed, onSnapshot: reportLinks });
  linkHandle = handle;
  publishFlags();

  void handle.ready.then((ready) => {
    if (linkHandle !== handle) return;
    linkOwned = ownsJob(ready, claimed);
    if (ready.status !== "attached" || ready.running === false) {
      // Nothing to follow, which is the ordinary case on load and not worth a word.
      linkHandle = null;
      publishFlags();
      return;
    }
    // Confirmed running, so the bar's cancel control and the locked links box can appear. Until this
    // answer there is nothing to prove a walk exists, and a page that locked itself on the guess would
    // grey out the links box on every load.
    linkLive = true;
    publishFlags();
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
    if (!profileHandle && !fetchInFlight) {
      setStatus(linkOwned ? "Getting clip links\u2026" : "Link lookup already running\u2026");
    }
  });

  return handle.promise.then((outcome) => {
    if (linkHandle !== handle) return outcome;
    linkHandle = null;
    linkOwned = false;
    linkLive = false;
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
 * A profile read puts its clips at the front, so a profile read after a paste lands above what was
 * already showing — and so does a paste (see `adoptLookupCards`), which is what the docs have always
 * said and what the grid does. The returned clips are the caller's hook for later finding exactly
 * what it contributed — a profile scrape needs it to re-order its own clips once the finished list
 * arrives.
 *
 * A clip with no video link is still accepted when the server says it can fetch one later
 * (`needsUrl`); a clip that came back blank is a link we couldn't read, and stays out.
 *
 * "Already there" means the queue, not the record. A clip that saved earlier this session is a clip
 * the user can ask for again — the server queues a fresh card beside the record's row, and the row
 * stays put — so this page does the same: it only skips a clip it's already *queueing*, and leaves
 * whatever the record holds alone. That's the one clip that can be on the grid and in the record at
 * once, and it's the point of the whole change.
 */
function addClips(clips, at = "start", job = "") {
  const known = new Set(state.clips.map((clip) => clipKey(clip.link)));
  const fresh = clips.filter((clip) => (clip.url || clip.needsUrl) && !known.has(clipKey(clip.link)));
  if (!fresh.length) return [];

  // Fresh clips are ticked by default; the user can untick any of them to leave it out of a save.
  for (const clip of fresh) clip.selected = clip.selected !== false;
  // The same placement rule the server applies to its own copy of the grid, so the tiles don't jump
  // as a scrape streams in. See shared/grid-insert.js.
  state.clips = insertAt(state.clips, (clip) => clipKey(clip.link), fresh, { at });
  // Every path that puts clips on the page comes through here — a profile scrape's live pages, and a
  // page that re-attached to a scrape mid-flight — so this is the one place that has to tell the
  // server about them. The server dedupes by clip, so a scrape that streams the same clip twice, or a
  // second tab watching the same scrape, can't produce a second card. (A pasted-link lookup is the one
  // path that doesn't: the job has already put its clips on the server's grid itself.)
  grid.addClips(fresh, at, job);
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
  if (profileHandle || lookupHandle || linkHandle || fetchInFlight) {
    stopFetch();
    return;
  }

  const parsed = parseLinks(linksBox.value);
  // The queue only, as in `addClips`: a clip that saved earlier this session is one the user can ask
  // for again, so skipping it here would mean a paste of a saved clip doing nothing at all.
  const known = new Set(state.clips.map((clip) => clipKey(clip.link)));
  const newClips = parsed.clips.filter((url) => !known.has(clipKey(url)));

  // The box is left exactly as the user typed it: Fetch never edits it. Rewriting it to drop
  // already-known clips looks like the button cleared their input, and re-fetching is already
  // prevented by the `known` filter above, so the rewrite only ever costs them their text.
  if (!parsed.profiles.length && !newClips.length) {
    setStatus(known.size ? "Nothing new to fetch." : "Paste some Medal links first.");
    return;
  }

  fetchInFlight = true;
  fetchCancelled = false;
  // A fetch the user asked for is a fresh start: whatever an earlier "Clear queue" refused to draw
  // has nothing to do with this one.
  queueDropped = false;
  publishFlags();

  try {
    const notes = [];
    let added = 0;
    // Profiles first: they know where their clips belong, and clips they return are then
    // recognised as duplicates by the clip lookup below.
    const profileResult = await fetchProfiles(parsed.profiles);
    notes.push(...profileResult.notes);
    added += profileResult.added;

    // Cancelled means cancelled — including a profile-only paste, where nothing downstream would
    // otherwise notice. Without this the tail below runs anyway: it starts a fresh link walk, which
    // takes the progress bar back from the message the cancel just wrote and replaces "Stopped
    // reading @name." with "Getting clip links…", so the cancel looks like it did nothing. The
    // report still goes out, because what the user did was stop something and they're owed to know
    // it stopped.
    if (fetchCancelled) {
      resetPage();
      render();
      setStatus(joinNotes(notes) || "Fetch cancelled.");
      return;
    }

    if (newClips.length) {
      setStatus(`Looking up ${newClips.length} clip${newClips.length === 1 ? "" : "s"}…`);
      const { outcome } = await followLookup((onSnapshot) => startLookup(newClips, { onSnapshot }));
      // The job's own counts, not a tally of what this page was sent: a page that reloaded mid-lookup
      // has no memory of the clips it missed, and "Added N" is a sentence it still owes the user.
      added += Number(outcome.added) || 0;
      notes.push(...lookupNotes(outcome));
      // Walking away from a lookup this page didn't start isn't a failure — the other page is still
      // waiting on it, and its clips are landing in the stored grid either way.
      if (outcome.status === "detached") notes.push("Stopped following that lookup — it's still running on the server");
    }

    // Cancelled during the lookup: the tail below would take the progress bar back from the message the
    // cancel just wrote, which is the same reason it's skipped after a cancelled scrape.
    if (fetchCancelled) {
      resetPage();
      render();
      setStatus(joinNotes(notes) || "Fetch cancelled.");
      return;
    }

    resetPage();
    render();
    // The clips a Fetch produces land below the fold, and the page used to leave the view sitting at
    // the links box — so the first thing the button did was nothing you could see.
    if (added) revealGrid();
    // "Added N" leads, because that's the thing the user did. Anything else goes after it as a
    // separate sentence rather than being crammed in with "·" separators, which read like one
    // run-on figure ("Added 167 clips · @exampleuser: 167") and repeated the total back.
    const summary = added
      ? `Added ${added} clip${added === 1 ? "" : "s"} to your queue.`
      : notes.length
        ? ""
        : "Nothing new to add — those clips are already in your queue.";
    setStatus([summary, joinNotes(notes)].filter(Boolean).join(" "));
    // Sizes and links fill in behind the list rather than before it, which is the whole point: the
    // queue is visible straight away instead of after the slowest lookup. The lookup's clips are
    // sized as they land (see `adoptLookupCards`); this catches up anything else the grid still owes —
    // a profile's disguised clips, or clips a previous tab never got round to.
    probeAllSizes();
    resolveMissingLinks();
  } finally {
    fetchInFlight = false;
    publishFlags();
  }
}

/**
 * Stops the fetch this page is watching, as far as this page is allowed to.
 *
 * Only work this tab started can actually be stopped; on work it merely joined, the page detaches and
 * the other tab keeps it. That distinction is the whole reason the button sometimes leaves everything
 * running: a scrape, a lookup and a walk all run on the server's clock, so a second tab's Cancel must
 * not take away the read the first tab is waiting on.
 */
function stopFetch() {
  // Remembered so the fetch's own sequence stops at its next checkpoint rather than carrying on into
  // the next phase — a profile-only paste would otherwise report nothing had been cancelled at all.
  fetchCancelled = true;
  // A lookup this page only joined is left running for the same reason a scrape is: its clips are
  // landing in the stored grid whether or not this tab is still looking at them.
  const joinedOnly = !!profileHandle && !profileOwned;
  const hadOwnWork = fetchInFlight || (!!linkHandle && linkOwned) || (!!lookupHandle && lookupOwned);
  releaseScrape();
  if (lookupHandle) releaseLookup();
  // A walk this page only joined is left running — its urls are landing in the stored grid whether
  // or not this tab is still looking for them, and another tab may be waiting on them. The button is
  // only ever showing while the walk has been confirmed, which is also the point `linkOwned` became
  // knowable, so the two branches can be told apart here without guessing.
  if (linkHandle) {
    releaseLinkWatch(
      linkOwned
        ? "Cancelled the clip link lookup."
        : "Stopped following that link fetch — it's still running on the server.",
    );
  }
  publishFlags();
  // Otherwise the page looks like it did nothing at all: the grid keeps filling, because the read
  // really is still going and this page was never in a position to stop it.
  if (joinedOnly && !hadOwnWork) {
    setStatus("Stopped following that profile read — it's still running in the tab that started it.");
  }
}
/**
 * Follows a scrape this page found rather than started, dropping its clips into the queue as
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
  probeAllSizes();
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
    /** Stops the lookup or read this page is watching, as far as this page is allowed to. */
    stopFetch,
    /** Picks up a scrape this tab started before it reloaded, or one another tab is running. */
    resumeScrape,
    /** Picks up a pasted-link lookup this tab started before it reloaded, or one another tab is running. */
    resumeLookup,
    /** Picks up a link walk this tab started before it reloaded, or one another tab is running. */
    resumeLinks,
    /** Lets go of the scrape, stopping it on the server only when this page started it. */
    releaseScrape,
    probeClipSizes,
    /** Asks the server to size everything the grid still owes. See `probeAllSizes`. */
    probeAllSizes,
    resolveMissingLinks,
    missingLinks,
    /** Clears one clip's refusal and asks Medal for its link again (see `askAgainLink`). */
    askAgainLink,
    /**
     * Stops this page's polls as it goes away, leaving its state alone.
     *
     * Nothing the fetch side starts is touched, because nothing it starts dies with the page any
     * more: the scrape, the lookup, the walk and the size pass are all the server's jobs, and the next
     * load re-attaches to them. Cancelling them here would undo the whole point of that — and a tab
     * that merely joined another tab's job must not stop it by closing.
     *
     * So this only stops the *asking*: a poll that fires into a document that's already gone is a
     * request for a snapshot nobody will draw. Nothing is reset, because a page parked in the
     * back/forward cache comes back to the watches it had.
     */
    abortInFlight: () => {
      profileHandle?.abandon();
      lookupHandle?.abandon();
      linkHandle?.abandon();
      sizeHandle?.abandon();
    },
    /**
     * The stored queue has been emptied — by this tab's "Clear queue" or by a sibling's.
     *
     * Two things follow, and neither can be left to the job handles.
     *
     * The page stops drawing whatever the reads it was following send next. A scrape's clips only
     * ever reach the grid because a page put them there, so a tab that's still polling one will put
     * back clips the user just deleted — and the tab that pressed the button is often not the tab
     * that started the read. `queueDropped` is what refuses them, and it has to be a flag rather than
     * the absence of a handle because `releaseScrape` decides what to do with a job only once `ready`
     * has answered, which is a step *after* an answer that already landed.
     *
     * The page also stops following the reads, so it isn't left polling a job whose output it's
     * throwing away, and stops the ones it owns: the server cancels them all when the queue is
     * cleared, but a tab that keeps asking pays for snapshots it will not draw.
     */
    onQueueCleared: () => {
      queueDropped = true;
      stopEverything();
    },
    stopEverything,
  };
}
