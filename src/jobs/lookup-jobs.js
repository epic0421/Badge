// Resumable pasted-link lookups.
//
// A pasted list of clip links has to be scraped before it's a collection: each link costs a call to
// Medal's content API and, when that doesn't answer, a whole clip page. On a long paste that's
// minutes, and it used to happen inside the page — `POST /metadata` streamed records back and the
// page drew them, which meant a reload threw away every lookup already paid for and started buying
// the same pages again.
//
// So the lookup runs on the server's clock, exactly like a profile read or a link walk: it keeps
// going when nobody is watching, it writes each clip into the stored grid as it lands
// (`collectionStore.addClips`) so the answer outlives the tab that asked for it, and a page finds out
// how far it has got by asking.
//
// The registry and the finished-job sweep live in ./job-store.js. What's here is the scrape itself
// and the shape of its answer.
//
// A page's answer is one JSON object:
//   { job, state, running, total, done, added, failed, clips: [ { link, … }, … ] }
//
// `clips` is only what has landed since the caller last asked (it passes back the `done` from its
// last poll), so a page that has been watching pays for the records it hasn't seen and a page that
// just reloaded, which sends no `seen`, is handed the whole list — which is what lets a tab that
// closed halfway still draw everything the lookup found while it was gone.
//
// The job adds the clips to the grid itself, and echoes them, rather than leaving the adding to the
// page. That's the whole point of the job: a paste that was half-scraped when the tab went away is a
// paste that's half-collected when it comes back, with nobody needing to re-ask for the half that's
// already paid for. The echo is for the same reason the link walk echoes its urls — the page that
// *started* the lookup holds no cards for clips the server has just stored, and an empty answer would
// leave it staring at a grid it can't see.

import { randomBytes } from "node:crypto";

import { createJobStore } from "./job-store.js";
import { collectionStore, MAX_CARDS } from "../collection/store.js";
import { scrapeClip } from "../medal/clip.js";
import { clipKey } from "../../shared/medal-links.js";
import { MAX_JOB_MS } from "../../shared/link-walk-limits.js";
import { createLogger } from "../log.js";

const log = createLogger("lookup");

// Scraping one link is a content-API call and, atypically, a clip page. Twenty-wide is what the old
// `POST /metadata` used: wide enough that a 500-link paste drains in seconds rather than minutes,
// narrow enough that a paste can't become a flood on Medal.
const MAX_PARALLEL_SCRAPES = 20;
// A paste is bounded by the grid it's being added to. Anything past that couldn't be stored anyway.
const MAX_LINKS_PER_JOB = MAX_CARDS;

const store = createJobStore({ isRunning: (job) => job.state === "running" });

/**
 * Set once the process has been asked to stop: refuses new lookups (see `startLookupJob`) and makes
 * `shutdownJobs` idempotent, so a second SIGTERM doesn't restart the wait.
 */
let shuttingDown = false;

/** Whichever lookup is running right now, for a `GET /lookup` with no job id. */
export function runningJob() {
  return store.running();
}

/**
 * The lookup's state as one JSON object — the only way a page learns how it's going.
 *
 * `seen` is how many records the caller says it already holds, and `clips` is what has landed since.
 * It's an optimisation and nothing else: leave it off and the reply is the whole list from the
 * beginning, which is what a page that has lost its grid has to send.
 *
 * `added` is counted by the job rather than by the caller because a page that reloaded mid-lookup has
 * no memory of the records it missed, and "Added N clips" is a sentence it still owes the user.
 */
export function snapshotPayload(job, seen = 0, extra = {}) {
  const from = Number.isInteger(seen) && seen > 0 ? Math.min(seen, job.results.length) : 0;
  return {
    job: job.id,
    state: job.state,
    // Spelled out alongside `state` rather than left to the caller to infer, because it's the field
    // the poller stops on (see public/js/lib/job-poll.js) and every job endpoint answers that
    // question the same way.
    running: job.state === "running",
    total: job.links.length,
    done: job.results.length,
    added: job.added,
    failed: job.failed,
    dropped: job.dropped,
    clips: job.results.slice(from),
    // Which limit ended the lookup, when it ran into one. It's the difference between a lookup that
    // finished and one that gave up part way, and a page that can't tell them apart tells the user
    // the wrong thing about the links that never got answered.
    ...(job.stopped ? { stopped: job.stopped } : {}),
    // `joined`, when the caller is the POST that started or joined this lookup: it's the only thing
    // that lets a page tell "my lookup" from "someone else's".
    ...extra,
  };
}

function finish(job, result = {}) {
  if (job.state !== "running") return;
  job.state = result.cancelled ? "cancelled" : "finished";
  job.result = result;
  job.finishedAt = Date.now();

  log.at(result.error ? "warn" : "info", "lookup finished", {
    job: job.id,
    total: job.links.length,
    added: job.added,
    failed: job.failed,
    dropped: job.dropped,
    cancelled: Boolean(result.cancelled),
    stopped: job.stopped || undefined,
    error: result.error || undefined,
    ms: job.startedAt ? Date.now() - job.startedAt : undefined,
  });
}

function fail(job, message) {
  finish(job, { error: message });
}

/**
 * Marks the lookup cancelled.
 *
 * Cancellation is cooperative: a worker notices between links, and a scrape already in flight runs
 * to the end of that fetch — it's paid for either way, and its clip is still worth storing.
 *
 * `discard` is a different question, and the two must not be collapsed into one flag. "Stop buying
 * more" is what a Cancel means, and an answer that has already arrived is still worth keeping. "The
 * grid you were writing into has been emptied" is what a clear means, and an answer that arrives now
 * would put a clip the user just deleted back on the grid. Only `cancelRunningJobs` passes it.
 */
function cancelJob(id, { discard = false } = {}) {
  const job = store.find(id);
  if (!job || job.state !== "running") return null;

  job.aborted = true;
  if (discard) job.discard = true;
  finish(job, { cancelled: true });
  log.info("lookup cancelled", { job: job.id, done: job.results.length, total: job.links.length });
  return job;
}

/**
 * Works through the job's queue, storing each clip into the grid as it lands.
 *
 * The queue is read through a shared cursor rather than snapshotted, because `appendLinks` extends it
 * while the lookup runs: a second tab, or this tab after a reload, adds the links it's holding without
 * starting a second scrape over the ones already in progress.
 */
async function runLookup(job) {
  const worker = async () => {
    while (!job.aborted && !job.stopped) {
      // Checked before advancing, not after: a worker that finds nothing must leave the cursor where
      // it is, or a link appended afterwards sits at an index every worker has already stepped over.
      if (job.cursor >= job.links.length) return;
      // The count bound is on the *cursor*, not on the length of the queue: a paste over the cap is
      // truncated by the grid's own cap and reported from there, while this is the guard against a
      // lookup that keeps being joined until it has bought more Medal pages than any one job should.
      if (job.cursor >= MAX_LINKS_PER_JOB) {
        stopAtLimit(job, "count");
        return;
      }
      // The time limit is checked here rather than on a timer because a lookup has no timer: it's a
      // handful of workers and nothing else, and a deadline nobody can miss is worth more than one
      // that has to be cleared on every exit path.
      if (Date.now() - job.startedAt >= MAX_JOB_MS) {
        stopAtLimit(job, "time");
        return;
      }
      const index = job.cursor;
      job.cursor += 1;
      await answerOne(job, index, job.links[index]);
    }
  };

  try {
    await Promise.all(Array.from({ length: MAX_PARALLEL_SCRAPES }, worker));
    // Whatever is still sitting in the reorder buffer is answered but couldn't be flushed in order —
    // a cancelled lookup, or one that stopped at a limit. It goes out to pages anyway: the work is
    // paid for, and a page that never hears about it can't explain the clips it's missing.
    flushBuffer(job, true);
    // A cancelled lookup has already been closed out; do not resurrect it.
    if (!job.aborted) finish(job);
  } catch (error) {
    if (!job.aborted) fail(job, error?.message || "Clip lookup failed.");
  }
}

/**
 * Ends a lookup that has run into one of its limits, naming the limit.
 *
 * Only the first worker to notice gets to say why: the others are already on their way out through
 * the `job.stopped` check, and letting them overwrite the reason would turn "this lookup covered 2 000
 * of your 3 000 links" into "this lookup ran out of time", which is a different sentence to tell the
 * user.
 */
function stopAtLimit(job, reason) {
  if (job.stopped) return;
  job.stopped = reason;
  log.warn("lookup hit its limit", { job: job.id, reason, done: job.results.length, total: job.links.length });
}

/**
 * Scrapes one link and hands the record to the reorder buffer.
 *
 * `scrapeClip` never throws — a link it can't read comes back blank — so there's no error path here
 * beyond counting. A blank record is still an answer: it advances the buffer, which is what stops one
 * unreadable link at the head of a paste from holding up every clip behind it.
 */
async function answerOne(job, index, link) {
  const record = await scrapeClip(link);
  // The grid this lookup was writing into has been emptied. The scrape is already paid for, but the
  // clip it describes is one the user has just deleted, so the answer goes nowhere: not into the
  // buffer, not into the grid, and not into `results`, which is what a page would draw as a card.
  if (job.discard) return;
  // A refusal is an answer about a clip that isn't in the collection, so it's reported as a bare
  // `{ link }` with nothing in it: the page counts it for its "N links couldn't be read" and there is
  // nothing to draw.
  if (!record.url) {
    job.failed += 1;
    job.buffer.set(index, { link, failed: true });
  } else {
    job.buffer.set(index, record);
  }
  flushBuffer(job, false);
}

/**
 * Stores and reports the longest run of answers that has arrived in the order the links were pasted.
 *
 * Scrapes land out of order, but where a clip lands in the collection is decided by the order it was
 * pasted — so an answer can't simply be appended the moment it arrives, or a paste would end up in
 * whatever order Medal happened to answer in. Each answer waits in the buffer until every link ahead
 * of it has been answered, and then the whole run goes in at once, in paste order.
 *
 * `scrapeClip` answers every link (a failure is a blank, not a hang), so the buffer always drains.
 * `force` drains what's there regardless, for the one case where it won't: a lookup that was
 * cancelled or stopped at a limit, where the links ahead in the queue are never going to be answered
 * and the clips behind them are already paid for.
 */
function flushBuffer(job, force) {
  // The grid this lookup was writing into has been emptied. Anything still waiting here — and
  // anything the final forced drain would sweep out of order — describes a clip the user has just
  // deleted, so it is thrown away rather than stored or echoed. The buffer is cleared all the same:
  // leaving it would hand the next flush a pile of answers to do the same wrong thing with.
  if (job.discard) {
    job.buffer.clear();
    return;
  }
  const run = [];
  while (job.buffer.has(job.next)) {
    run.push(job.buffer.get(job.next));
    job.buffer.delete(job.next);
    job.next += 1;
  }
  if (force) {
    // Out of order, but not lost: these are clips the server has already bought.
    const rest = [...job.buffer.entries()].sort((a, b) => a[0] - b[0]);
    for (const [, record] of rest) run.push(record);
    job.buffer.clear();
  }
  if (!run.length) return;

  // The grid write is the whole reason this is a server job. A scraped clip goes into the stored grid
  // the moment it's known, which is what lets a tab that closed mid-paste (or never existed) still
  // find the clips there on the next load.
  const fresh = run.filter((record) => !record.failed);
  // The first run of a paste goes above everything already on the grid, which is where a paste has
  // always landed. Every run after it goes *behind the last clip of the run before it* — adding each
  // run at the top would put the paste in reverse, handful by handful, because the second handful
  // would arrive above the first.
  const { added = 0, inserted = [], dropped = 0 } = fresh.length
    ? collectionStore.addClips(fresh, job.lastLink ? { at: "start", after: job.lastLink } : { at: "start" })
    : {};
  job.added += added;
  job.dropped += dropped;
  if (inserted.length) job.lastLink = inserted[inserted.length - 1].link;

  // Every answer goes out to pages, refusals included, so a watcher's counts match the job's own and
  // a page can say how many of *its* links couldn't be read rather than guessing from what it didn't
  // get. The cards are copies: the grid's own cards are live objects, and handing one to a page would
  // let that page write through it into the store.
  const stored = new Map(inserted.map((card) => [clipKey(card.link), card]));
  for (const record of run) {
    if (record.failed) {
      job.results.push({ link: record.link, failed: true });
      continue;
    }
    const card = stored.get(clipKey(record.link));
    // A clip the grid already held isn't reported as new: the page has it, and asking it to draw a
    // second card for a clip it's already drawing is how a paste ends up with two tiles.
    job.results.push(card ? { link: record.link, clip: { ...card } } : { link: record.link, duplicate: true });
  }
}

function createJob(links) {
  const job = store.createJob(randomBytes(12).toString("hex"));
  job.state = "running";
  job.links = [...links];
  // Clip keys already queued, so a joining caller's list can't make the lookup pay for one clip twice.
  job.keys = new Set(links.map((link) => clipKey(link)).filter(Boolean));
  job.cursor = 0;
  // Answers waiting for the links ahead of them to arrive, as `link index -> record`.
  job.buffer = new Map();
  // The next index the grid is owed, which is what makes the flush run contiguous.
  job.next = 0;
  job.results = [];
  job.added = 0;
  job.failed = 0;
  // Valid clips the grid's cap refused. Reported the way the collection route reports its own drops,
  // because a paste that quietly stops growing looks like the app losing clips at random.
  job.dropped = 0;
  // The last card this lookup put on the grid, as a link. It's the cursor the next handful is added
  // behind, and it's what keeps a long paste in paste order rather than in reverse by run.
  job.lastLink = "";
  job.aborted = false;
  // Set only when the grid this lookup writes into has been emptied ("Clear collection"). `aborted`
  // means "stop buying more, keep what you have"; `discard` means "what you have is no longer
  // wanted". A Cancel sets the first alone, so a scrape already paid for still lands.
  job.discard = false;
  // Which limit ended the lookup, if one did: "count" or "time". Null while it's running, absent from
  // the snapshot of a lookup that simply finished.
  job.stopped = null;
  job.startedAt = Date.now();
  return store.add(job);
}

/**
 * Queues `links` on the running lookup, or starts one if there isn't one.
 *
 * Joining rather than refusing is what makes a reload and a second tab free: both arrive holding links
 * the lookup is already working through, and a refusal would read as a failure to a page that has done
 * nothing wrong. Only links the lookup hasn't already queued are added, so a reload doesn't double the
 * work.
 *
 * Returns `{ ok, job, joined, added }` — `added` is how many links the lookup didn't already have.
 */
export function startLookupJob(links) {
  const wanted = [...new Set((Array.isArray(links) ? links : []).map((link) => String(link || "").trim()).filter(Boolean))];

  // Asked to stop: a lookup started now would be cancelled before it could store anything, so refuse
  // it the same way a full server would.
  if (shuttingDown) {
    log.warn("lookup refused, server is stopping", { links: wanted.length });
    return { ok: false, reason: "stopping" };
  }

  if (!wanted.length) return { ok: false, reason: "empty" };

  const existing = store.running();
  if (existing) {
    const added = appendLinks(existing, wanted);
    log.debug("lookup joined", { job: existing.id, links: wanted.length, added });
    return { ok: true, job: existing, joined: true, added };
  }

  const job = createJob(wanted);
  log.info("lookup started", { job: job.id, links: job.links.length });
  // Deliberately not awaited: the lookup outlives the request that started it. Kept on the job so
  // `shutdownJobs` can wait for it to notice the cancel.
  job.settled = runLookup(job);
  return { ok: true, job, joined: false, added: wanted.length };
}

/**
 * Adds the links a joining caller holds to the lookup's queue. Returns how many were new.
 *
 * Only ever called on a running lookup — `startLookupJob` starts a fresh job rather than reviving a
 * finished one — so there are always workers still reading the cursor, and a link pushed here is
 * picked up by whichever one comes back for its next scrape. A caller can't slip in *after* the last
 * worker gave up either: the drain-to-finish sequence is microtasks all the way down, and a request
 * handler is a macrotask, so it cannot interleave there.
 *
 * A joined link sits at the end of the queue, so it lands in the grid after the links it joined rather
 * than in the middle of them. That's the honest order: the two callers' pastes are different pastes,
 * and interleaving them would be worse than sequencing them.
 */
function appendLinks(job, links) {
  const fresh = [];
  for (const link of links) {
    const key = clipKey(link);
    if (key && job.keys.has(key)) continue;
    if (key) job.keys.add(key);
    job.links.push(link);
    fresh.push(link);
  }
  return fresh.length;
}

export function findJob(id) {
  return store.find(id);
}

export function cancelLookupJob(id) {
  return cancelJob(id);
}

/**
 * Stops every running lookup, because the grid they were working for has gone away.
 *
 * "Clear collection" is the caller. A lookup spends a Medal request per link and writes the clips into
 * the stored grid, so once the grid is empty there is nothing left to be useful about it — it is
 * scraping clips the user has just deleted.
 *
 * It can't be left to the tab that started the lookup, which is what the page's Cancel button does: a
 * page only ever stops a lookup it owns, and the tab that started this one may be closed, or may be a
 * second tab that never sees the clear. The server is the only place that knows the grid is gone.
 *
 * Returns how many lookups were stopped, so a caller can log the fact without reaching into the
 * registry itself.
 *
 * Unlike a page's Cancel, this also sets `discard`: the grid the lookup was filling is gone, so an
 * answer that arrives after the clear is not work worth keeping but a deleted clip being put back.
 */
export function cancelRunningJobs() {
  let cancelled = 0;
  for (const job of [...store.all()]) if (cancelJob(job.id, { discard: true })) cancelled += 1;
  return cancelled;
}

/**
 * Stops every lookup for shutdown and resolves once they have stopped.
 *
 * Cancellation is cooperative — a worker only notices between links, and a scrape already in flight
 * runs to the end of that fetch — so this waits on the lookup's own promise rather than just flipping
 * the flag. A lookup that ignores the signal is still bounded by the caller's shutdown deadline.
 */
export async function shutdownJobs() {
  if (shuttingDown) return;
  shuttingDown = true;

  const running = [...store.all()].filter((job) => job.state === "running");
  if (!running.length) return;

  log.info("stopping clip lookups for shutdown", { jobs: running.length });
  for (const job of running) cancelJob(job.id);
  await Promise.all(running.map((job) => job.settled.catch(() => {})));
}

// Test hook: how many lookups are still running. A case that ends while one is in flight would
// otherwise hand the next case a lookup it never asked for.
export function activeLookupJobCount() {
  return [...store.all()].filter((job) => job.state === "running").length;
}

// Test hook: forget every job so cases do not leak into each other.
export function resetLookupJobs() {
  store.clear();
}
