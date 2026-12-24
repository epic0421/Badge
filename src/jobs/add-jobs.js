// @ts-check
// The add job: one job that turns whatever the user pasted into a queue.
//
// It reads profiles, scrapes pasted links, unlocks disguised clips and measures files, and it writes
// each clip into the stored grid the moment it's known. The page asks for links and then asks how
// it's going; it owns nothing in between.
//
// The four kinds of work run as four *pumps* over four queues that grow as earlier pumps feed them,
// so a clip's size is asked about while the profile that yielded it is still being read.
//
// A page's answer is one JSON object:
//   { job, state, running, phase, total, read, added, failed, dropped,
//     urlsFailed, urlsPending, sizesPending, events: [ … ] }
//
// `events` is only what has happened since the caller last asked (it passes back the `done` from its
// last poll); a page that just reloaded sends no `seen` and is handed the whole log.
//
// The registry and the finished-job sweep live in ./job-store.js. What's here is the pipeline itself
// and the shape of its answer.

import { randomBytes } from "node:crypto";

import { createJobStore } from "./job-store.js";
import { createJobLifecycle } from "./job-lifecycle.js";
import { queueStore, MAX_CARDS } from "../queue/store.js";
import { scrapeProfile } from "../medal/profile.js";
import { scrapeClip } from "../medal/clip.js";
import { clipPageUrl } from "../medal/clip-url.js";
import { probeSize } from "../cdn/size.js";
import { isAllowedVideoUrl } from "../cdn/client.js";
import { MAX_PARALLEL_URL_LOOKUPS } from "../medal/records.js";
import { canonicalizeMedalLink, clipIdFrom, clipKey, looksLikeMedalLink, profileNameFrom } from "../../shared/medal-links.js";
import { linkIsChasable } from "../../shared/link-retry.js";
import { MAX_LINKS_PER_JOB, MAX_JOB_MS } from "../../shared/link-walk-limits.js";
import { createLogger } from "../log.js";

const log = createLogger("add");

// The pumps run at different widths because they're different kinds of request: a clip page is
// ~285 KB against a rate limit of ~7 a second, a size probe is a 2 KB range request, and a profile
// read is a walk that would only make itself slow by competing with itself.
const MAX_PARALLEL_SCRAPES = 20;
const MAX_PARALLEL_PROBES = 32;
// One profile walk at a time. Two at once doesn't finish sooner — Medal's feed is the bottleneck —
// and it doubles the number of clips arriving on the grid at once, which is what makes the order a
// user can follow.
const MAX_PARALLEL_PROFILES = 1;

/**
 * A clip as the scrape pump hands it on: `scrapeClip`'s record, or a bare marker saying the link
 * couldn't be read. Only `link` and `url` matter past this point — `addClips` sanitises the rest.
 *
 * @typedef {{ link: string, url?: string, failed?: boolean }} ReadRecord
 */

/**
 * What the grid already knows about a clip, as the job caches it: enough to decide whether the clip
 * still owes a page or a probe, and nothing else. The three `shared/link-retry.js` fields are what
 * `linkIsChasable` reads; `size` and `probed` come along from the store's copies because a card that
 * has a url but was never measured is a clip an earlier job ran out of time on, and telling that
 * apart is the difference between re-probing it and leaving it alone.
 *
 * @typedef {import("../../shared/link-retry.js").LinkRetryClip & { size?: number, probed?: boolean }} ClipMarks
 */

/** One queued size probe. */
/** @typedef {{ link: string, url: string }} SizeTarget */

/**
 * One line of the job's event log — the page's whole view of what the job has done since it last
 * asked. Nine shapes, and which one it is tells the page what to draw: a new card, a url for a card
 * it already holds, a size, a refusal, a clip it already had, or a profile's tally.
 *
 * @typedef {{ link: string, clip: import("../queue/cards.js").Card }
 *   | { link: string, url: string }
 *   | { link: string, url: "", at: string }
 *   | { link: string, url: null, skipped?: true }
 *   | { link: string, size: number, probed: boolean }
 *   | { link: string, failed: true }
 *   | { link: string, duplicate: true }
 *   | { link: string, name: string, count: number, note?: string, order?: string[] }
 *   | { link: string, name: string, error: string }} AddEvent
 */

/**
 * A job as this module holds it: the registry's base job (./job-store.js) plus the pipeline — four
 * queues with a cursor each, the sets that stop one clip being paid for twice, and the counters the
 * snapshot reports. Declared here rather than there because the pipeline is this job's business
 * alone; `newJob` is the one place that builds it.
 *
 * @typedef {import("./job-store.js").Job & {
 *   state: "running" | "finished" | "cancelled" | "failed",
 *   profiles: string[],
 *   clips: string[],
 *   urls: string[],
 *   sizes: SizeTarget[],
 *   profileCursor: number,
 *   clipCursor: number,
 *   urlCursor: number,
 *   sizeCursor: number,
 *   active: number,
 *   activeByPhase: { resolving: number, sizing: number },
 *   _waiters: (() => void)[],
 *   closed: boolean,
 *   aborted: boolean,
 *   stopped: string | null,
 *   error: string,
 *   keys: Set<string>,
 *   profileKeys: Set<string>,
 *   urlIds: Set<string>,
 *   sizeKeys: Set<string>,
 *   gridState: Map<string, ClipMarks>,
 *   clipBuffer: Map<number, ReadRecord>,
 *   clipNext: number,
 *   events: AddEvent[],
 *   read: number,
 *   added: number,
 *   failed: number,
 *   dropped: number,
 *   urlsFailed: number,
 *   lastLink: string,
 *   controller: AbortController,
 *   startedAt: number,
 *   discard?: boolean,
 * }} AddJob
 */

/** @param {AddJob} job */
const isRunning = (job) => job.state === "running";
const store = createJobStore({ isRunning });

/**
 * Whether a late answer may still write anything: into the grid, into the event log, or into a
 * counter.
 *
 * Every way a job stops disqualifies it, for different reasons. A cancelled job has been told to
 * stop buying more, so an answer that arrives afterwards is one the user asked to stop at — the
 * clips already on the grid stay, but nothing new goes in. A job whose clips were discarded is
 * writing into a grid the user has emptied, so any answer at all is a deleted clip put back.
 *
 * A limit or worker failure can leave `state` running while the other workers wind down, so the
 * stopped and aborted flags are checked as well as the state. Every write goes through one of the
 * four guarded functions below — `insertCards`, `recordUrl`, `probeOne` and the buffer flush — so
 * this is asked there rather than at each call site.
 */
const mayWrite = (/** @type {AddJob} */ job) =>
  job.state === "running" && !job.stopped && !job.aborted && !job.discard;

const lifecycle = createJobLifecycle({
  store,
  isRunning,
  cancel: (job) => cancelJob(job.id),
  log,
  noun: "add jobs",
});

/** Whichever add job is running right now, for a `GET /add` with no job id. */
export function runningJob() {
  return store.running();
}

/**
 * The job's state as one JSON object — the only way a page learns how it's going.
 *
 * `seen` is how many events the caller says it already holds, and `events` is what has happened
 * since. Leave it off and the reply is the whole log from the beginning.
 *
 * A job whose clips were thrown away by "Clear queue" answers with an empty log and an added count of
 * zero. Its clips are the ones the user just deleted, and a tab that's still polling — the tab that
 * started the job, or one that only joined it — must not be handed them back to draw.
 */
/**
 * @param {AddJob} job
 * @param {number} [seen]
 * @param {Record<string, unknown>} [extra]
 */
export function snapshotPayload(job, seen = 0, extra = {}) {
  const discarded = Boolean(job.discard);
  const from = Number.isInteger(seen) && seen > 0 ? Math.min(seen, job.events.length) : 0;
  return {
    job: job.id,
    state: job.state,
    // Spelled out rather than left to the caller to infer: it's the field the poller stops on
    // (see public/js/lib/job-poll.js), and every job endpoint answers it the same way.
    running: job.state === "running",
    phase: phaseOf(job),
    total: job.profiles.length + job.clips.length,
    read: job.read,
    added: discarded ? 0 : job.added,
    failed: job.failed,
    dropped: job.dropped,
    urlsFailed: job.urlsFailed,
    urlsPending: Math.max(0, job.urls.length - job.urlCursor),
    sizesPending: Math.max(0, job.sizes.length - job.sizeCursor),
    // The full width of the two back pumps, so a page can fill a bar during the long resolving and
    // sizing phases rather than sliding an indeterminate one. They grow as the front pumps discover
    // work: a climbing target tells the truth about a profile that keeps yielding clips, where a
    // fixed one would read as progress that has stalled.
    urlsTotal: job.urls.length,
    sizesTotal: job.sizes.length,
    events: discarded ? [] : job.events.slice(from),
    // The absolute count of events this job has ever produced, so the caller can echo it back as the
    // next `?seen=`. A poll that was dropped or never sent costs nothing: the next snapshot restates
    // the number.
    seen: job.events.length,
    // Which limit ended the job, when it ran into one. A page that can't tell "finished" from "gave
    // up part way" tells the user the wrong thing about the clips that never got answered.
    ...(job.stopped ? { stopped: job.stopped } : {}),
    ...(job.error ? { error: job.error } : {}),
    // `joined`, when the caller is the POST that started or joined this job: it's the only thing that
    // lets a page tell "my job" from "someone else's".
    ...extra,
  };
}

/**
 * Which part of the pipeline is holding the job up, for the page's one line of progress.
 *
 * Approximate by design: the pumps overlap, so "sizing" while a profile is still being read is a
 * true statement about the *waiting* work and a false one about the only work. Reading wins the
 * tie because it's the part a user waits longest for and the one whose name they typed.
 *
 * A cursor alone can't answer the question, because it catches up with its queue the moment the last
 * item is *handed* to a worker — which is the start of that item's work, not the end. So the two back
 * pumps are also asked whether they have anything in flight; without that, a job spends the whole of
 * its tail reporting "reading", and a sweep (which has no profiles or clips to read, ever) reports
 * nothing else for its entire life.
 *
 * Exported for `src/http/boot-state.js`, which has to answer "can this job still bring in clips?"
 * before any page has asked a question.
 */
/**
 * @param {AddJob} job
 * @returns {"done" | "reading" | "resolving" | "sizing"}
 */
export function phaseOf(job) {
  if (job.state !== "running") return "done";
  if (job.profileCursor < job.profiles.length) return "reading";
  if (job.clipCursor < job.clips.length) return "reading";
  if (job.urlCursor < job.urls.length || job.activeByPhase.resolving > 0) return "resolving";
  if (job.sizeCursor < job.sizes.length || job.activeByPhase.sizing > 0) return "sizing";
  return "reading";
}

/**
 * @param {AddJob} job
 * @param {{ cancelled?: boolean, error?: string }} [result]
 */
function finish(job, result = {}) {
  if (job.state !== "running") return;
  job.state = result.cancelled ? "cancelled" : result.error ? "failed" : "finished";
  job.finishedAt = Date.now();
  // A pump that parked a moment ago has to be let out or `settled` never resolves and shutdown waits
  // on the deadline instead of on the job.
  wake(job);

  log.at(result.error ? "warn" : "info", "add finished", {
    job: job.id,
    total: job.profiles.length + job.clips.length,
    added: job.added,
    failed: job.failed,
    dropped: job.dropped,
    urlsFailed: job.urlsFailed,
    cancelled: Boolean(result.cancelled),
    stopped: job.stopped || undefined,
    error: result.error || undefined,
    ms: job.startedAt ? Date.now() - job.startedAt : undefined,
  });
}

/** @param {AddJob} job @param {string} message */
function fail(job, message) {
  finish(job, { error: message });
}

// ---- The pumps ----
//
// A pump that found nothing to do must *wait* rather than return, because another pump is about to
// feed it. That rules out a plain worker loop over a queue, which ends the moment its cursor catches
// up with the queue's length.
//
// So the job isn't simply "out of work" — it might be about to receive some. It closes when, and only
// when, no worker is running and every cursor has caught up with its queue. `settle` is that check,
// and it runs synchronously in the moment after each completed item, which is what makes the close
// race-free: a POST is a macrotask and cannot slip a link in between the last worker giving up and
// the job closing.

/** Parks the calling pump until something is appended to one of its queues, or the job ends. */
/** @param {AddJob} job @returns {Promise<void>} */
function wait(job) {
  return new Promise((/** @type {(value: void) => void} */ resolve) => job._waiters.push(resolve));
}

/** Lets every parked pump look again. Called by anything that appends, and by every way a job ends. */
/** @param {AddJob} job */
function wake(job) {
  const waiters = job._waiters;
  job._waiters = [];
  for (const resolve of waiters) resolve();
}

/**
 * Ends a job that has run into one of its limits, naming the limit.
 *
 * Only the first worker to notice gets to say why: the others are already leaving through the
 * `job.stopped` check, and letting them overwrite the reason would turn "this walk covered 2 000 of
 * your 3 000 clips" into "this walk ran out of time". It also has to wake the parked pumps, which
 * would otherwise sit out the rest of the job's life.
 */
/** @param {AddJob} job @param {string} reason */
function stopJob(job, reason) {
  if (job.stopped) return;
  job.stopped = reason;
  // Closed as well as stopped, and here rather than in `settle`: every pump loop tests `stopped`, so
  // from this instant the loops are leaving and nothing is going to read what gets appended. `settle`
  // only sets `closed` once `job.active` reaches zero, which can be a whole profile read away, and a
  // join during that window is answered `202 queued` for links that are never looked at.
  job.closed = true;
  log.warn("add hit its limit", { job: job.id, reason, added: job.added });
  wake(job);
}

/**
 * Closes the job when its work has run out.
 *
 * Called after every completed item rather than on a timer, because "is anything still owed?" only
 * changes answer when an item finishes or something is appended — and appending can't be the moment
 * that answers it, since a pump is always about to be handed work it hasn't looked at yet.
 */
/** @param {AddJob} job */
function settle(job) {
  if (job.closed || job.state !== "running") return;
  if (job.active > 0) return;
  if (job.profileCursor < job.profiles.length) return;
  if (job.clipCursor < job.clips.length) return;
  if (job.urlCursor < job.urls.length) return;
  if (job.sizeCursor < job.sizes.length) return;
  job.closed = true;
  wake(job);
}

/**
 * Runs `worker(index, item)` over `queue` in at most `limit` concurrent loops, waiting when the queue
 * runs dry rather than returning, and exits when the job closes, is cancelled, or hits a limit.
 *
 * Never rejects: one pump throwing takes the whole job down (there's no sensible "and the other
 * three carried on" answer), but it takes it down as a *reported* failure rather than as an
 * unhandled rejection.
 */
/**
 * @template Q
 * @param {AddJob} job
 * @param {Q[]} queue
 * @param {"profileCursor" | "clipCursor" | "urlCursor" | "sizeCursor"} cursorKey
 * @param {{ limit: number, worker: (index: number, item: Q) => Promise<void>, maxCount?: number, phase?: "resolving" | "sizing" | null }} options
 * @returns {Promise<void[]>}
 */
function runPump(job, queue, cursorKey, { limit, worker, maxCount = Infinity, phase = null }) {
  const loop = async () => {
    while (!job.aborted && !job.stopped && !job.closed) {
      if (job[cursorKey] >= queue.length) {
        await wait(job);
        continue;
      }
      if (job[cursorKey] >= maxCount) {
        stopJob(job, "count");
        return;
      }
      if (Date.now() - job.startedAt >= MAX_JOB_MS) {
        stopJob(job, "time");
        return;
      }
      const index = job[cursorKey];
      job[cursorKey] = index + 1;
      job.active += 1;
      if (phase) job.activeByPhase[phase] += 1;
      try {
        await worker(index, queue[index]);
      } catch (/** @type {any} */ error) {
        if (!job.error) job.error = error?.message || "Add failed.";
        job.aborted = true;
        // Un-joinable from here, for the same reason `stopJob` does it: the loops are leaving, and a
        // join before the last in-flight worker lands would be promised to links nobody will read.
        job.closed = true;
        wake(job);
        return;
      } finally {
        job.active -= 1;
        if (phase) job.activeByPhase[phase] -= 1;
        settle(job);
      }
    }
  };

  return Promise.all(Array.from({ length: limit }, loop));
}

/**
 * Drives the job: four pumps over four queues, and the one place that says how the job ended.
 *
 * The pumps are started together rather than one after another: a clip's size is asked about while
 * the profile that yielded it is still being read.
 */
/** @param {AddJob} job */
async function runAdd(job) {
  await Promise.all([
    runPump(job, job.profiles, "profileCursor", {
      limit: MAX_PARALLEL_PROFILES,
      worker: (_index, link) => readProfile(job, link),
    }),
    runPump(job, job.clips, "clipCursor", {
      limit: MAX_PARALLEL_SCRAPES,
      worker: (index, link) => readClip(job, link, index),
      maxCount: MAX_CARDS,
    }),
    runPump(job, job.urls, "urlCursor", {
      // These are the same rate-limited clip pages, so the same slot count; a second walker would
      // only be double the traffic Medal allows.
      limit: MAX_PARALLEL_URL_LOOKUPS,
      worker: (_index, link) => resolveUrl(job, link),
      maxCount: MAX_LINKS_PER_JOB,
      phase: "resolving",
    }),
    runPump(job, job.sizes, "sizeCursor", {
      limit: MAX_PARALLEL_PROBES,
      worker: (_index, target) => probeOne(job, target),
      phase: "sizing",
    }),
  ]);

  // Whatever is still sitting in the reorder buffer couldn't be flushed in order; `force` drains it
  // anyway, since the work is paid for and a page that never hears about it can't explain the clips
  // it's missing. A cancelled, stopped or failed job is the exception and is already excluded: it
  // was told to stop, so the clips it hadn't reported yet are ones the user asked to stop at, not
  // ones it owes them.
  if (mayWrite(job)) flushClipBuffer(job, true);

  if (job.state !== "running") return;
  if (job.error) fail(job, job.error);
  else finish(job);
}

// ---- The four kinds of work ----

/**
 * Reads one profile, streaming its clips onto the grid as each page arrives.
 *
 * The streaming is the point: a thousand-clip profile is a thousand clips the user can start working
 * with before the walk is over.
 *
 * What the walk leaves behind is the order. A big profile is read from both ends of the feed and then
 * game by game, so its pages land out of order; the finished list is the sorted one, so the slots
 * this profile's clips occupy are refilled from it once it's over.
 */
/** @param {AddJob} job @param {string} link */
async function readProfile(job, link) {
  const name = profileNameFrom(link) || link;
  // The clips this profile actually put on the grid — as opposed to the ones the walk reported that
  // were already there. Reordering a card this profile didn't add would move a tile the user put
  // somewhere by hand.
  /** @type {Set<string>} */
  const contributed = new Set();

  const result = await scrapeProfile(link, {
    signal: job.controller.signal,
    onProgress: (fresh) => {
      if (!mayWrite(job)) return;
      insertCards(job, fresh, contributed);
    },
  });
  // A cancelled, stopped or failed job has already been closed out; don't resurrect it, and don't
  // reorder a grid that may already have been cleared.
  if (!mayWrite(job)) return;

  job.read += 1;
  if (job.discard) return;

  // The order the finished read reports, sent with the "finished" event so a page can lay its own
  // copy of the grid over the same slots. The server's grid is already reordered above; a page that
  // didn't reorder too would jump to the server's order on its next re-read, which is a tile shuffle
  // the user can see.
  //
  // It's the clips *this read put on the grid*, in the read's order — not the whole read: a clip that
  // was already on the grid isn't this read's to move, and dragging it along diverges from the server
  // in a way that shows up as a jump on the next re-read. Sending exactly the moved set means both
  // ends call the same `reorderSlots` with the same keys and land on the same grid. Only sent when a
  // reorder actually happened.
  /** @type {string[] | null} */
  let order = null;
  if (Array.isArray(result.clips) && result.clips.length > 1 && contributed.size > 1) {
    const readOrder = result.clips.map((clip) => clipKey(clip.link));
    if (queueStore.reorderSlots(contributed, readOrder)) {
      order = readOrder.filter((key) => contributed.has(key));
      // The reorder lifted this read's newest clip to the top of the run, but the job's cursor is the
      // last card it *inserted* — which is that same card, now sitting at the top. Left there, the next
      // profile anchors *inside* this one's block and the two interleave, so the cursor has to follow
      // the card down to the bottom of the run it just laid out.
      const tail = result.clips.findLast((clip) => contributed.has(clipKey(clip.link)));
      if (tail) job.lastLink = tail.link;
    }
  }

  if (result.error) {
    // A profile that failed has to say so. Dropping `error` makes every failure — rate limit, dead
    // profile, Medal being down — look like "@name: 0", indistinguishable from a quiet profile.
    job.failed += 1;
    pushEvent(job, { link, name, error: result.error });
    return;
  }

  // A profile that came back empty is worth its own sentence rather than a "0 from @name" count,
  // which reads like a bug when it's just a profile with nothing public on it.
  pushEvent(job, {
    link,
    name,
    count: Array.isArray(result.clips) ? result.clips.length : 0,
    note: result.note || undefined,
    ...(order ? { order } : {}),
  });
}

/**
 * Scrapes one pasted link and hands the answer to the reorder buffer.
 *
 * `scrapeClip` never throws — a link it can't read comes back blank — so there's no error path here
 * beyond counting. A blank record is still an answer: it advances the buffer, which is what stops one
 * unreadable link at the head of a paste from holding up every clip behind it.
 */
/** @param {AddJob} job @param {string} link @param {number} index */
async function readClip(job, link, index) {
  const record = await scrapeClip(link, { signal: job.controller.signal });
  // The scrape is already paid for, but the job that asked for it has stopped. A cancelled job was
  // told to stop buying more, and a discarded one was writing into a grid the user has emptied —
  // either way the answer goes nowhere, and buffering it would only hand it to the final flush.
  if (!mayWrite(job)) return;

  job.read += 1;
  // A refusal is an answer about a clip that isn't in the queue, so it's reported as a bare
  // `{ link, failed }`: the page counts it for its "N links couldn't be read" and there is nothing to
  // draw.
  if (record.url) {
    job.clipBuffer.set(index, record);
  } else {
    job.failed += 1;
    job.clipBuffer.set(index, { link, failed: true });
  }
  flushClipBuffer(job, false);
}

/**
 * Reports and stores the longest run of scrape answers that has arrived in the order the links were
 * pasted.
 *
 * Scrapes land out of order, but where a clip lands in the queue is decided by the order it was
 * pasted — so an answer can't simply be appended the moment it arrives, or a paste would end up in
 * whatever order Medal happened to answer in. Each answer waits in the buffer until every link ahead
 * of it has been answered, and then the whole run goes in at once, in paste order.
 *
 * `force` drains what's there regardless, for the one case where it won't drain itself: a job that
 * was cancelled or stopped at a limit, where the links ahead in the queue are never going to be
 * answered and the clips behind them are already paid for.
 */
/** @param {AddJob} job @param {boolean} force */
function flushClipBuffer(job, force) {
  if (!mayWrite(job)) {
    job.clipBuffer.clear();
    return;
  }

  /** @type {ReadRecord[]} */
  const run = [];
  while (job.clipBuffer.has(job.clipNext)) {
    // Guarded by `has` a line above, so the entry is there.
    run.push(/** @type {ReadRecord} */ (job.clipBuffer.get(job.clipNext)));
    job.clipBuffer.delete(job.clipNext);
    job.clipNext += 1;
  }
  if (force) {
    for (const [, record] of [...job.clipBuffer.entries()].sort((a, b) => a[0] - b[0])) run.push(record);
    job.clipBuffer.clear();
  }
  if (run.length) insertCards(job, run);
}

/**
 * One clip page, answered three ways, because the three mean different things downstream:
 *
 *   a url   — here it is; it goes into the grid.
 *   `""`    — Medal was asked and refused. Permanent for a while; the card is marked "unavailable".
 *   `null`  — nobody answered (Medal unreachable, the fetch threw). That says nothing about the
 *             clip, so a page that marked it unavailable would refuse to retry a clip that was fine
 *             all along — which is what a server restart mid-profile would do to the tail of a
 *             thousand-clip list.
 */
/** @param {AddJob} job @param {string} link */
async function resolveUrl(job, link) {
  // The grid is asked before the page is, because the grid is what an earlier pass left behind: a
  // clip that has a url needs nothing, and one refused inside the wait isn't worth another clip page
  // yet. Answered from the stored card rather than from the caller's list, so the rule holds for a
  // tab that has never seen the clip.
  const known = job.gridState.get(clipIdFrom(link));
  if (known?.url) {
    recordUrl(job, link, known.url);
    return;
  }
  if (known && !linkIsChasable(known)) {
    recordUrl(job, link, null, true);
    return;
  }

  const url = await askForUrl(link, job.controller.signal);
  recordUrl(job, link, url);
}

/** @param {string} link @param {AbortSignal} signal @returns {Promise<string | null>} */
async function askForUrl(link, signal) {
  const id = clipIdFrom(link);
  if (!id) return "";
  try {
    // The page, never the cheap redirect endpoint: for a batch it almost always points at Medal's
    // share re-encode rather than the clip itself, so asking for the page straight away skips a
    // wasted request every time. `clipPageUrl` rather than `realVideoUrl` because this caller has to
    // keep a refusal and a dropped fetch apart. See ../medal/clip-url.js.
    return await clipPageUrl(id, { signal });
  } catch {
    return null;
  }
}

/**
 * One url answer, in one place: counted, echoed to pages, and written into the grid.
 *
 * Both grid writes are stamps, not inserts: `stampUrl` and `stampLinkFailed` only touch a card that
 * is already on the grid, so an answer arriving after "Clear queue" is a no-op rather than a deleted
 * clip being put back.
 */
/**
 * @param {AddJob} job
 * @param {string} link
 * @param {string | null} url
 * @param {boolean} [skipped]
 */
function recordUrl(job, link, url, skipped = false) {
  // Every url answer the job gives comes through here, including the ones taken from the grid without
  // a request, so this is where "a stopped job says nothing about clips" is enforced.
  if (!mayWrite(job)) return;
  if (url) {
    pushEvent(job, { link, url });
    queueStore.stampUrl(link, url);
    enqueueSize(job, link, url);
    return;
  }
  if (url === "") {
    // A refusal is written into the grid too, with the moment it was refused: the flag and the
    // timestamp say "refused, and not yet again" plainly enough that the walk can skip the clip
    // instead of re-paying a page for it on every reload. See shared/link-retry.js.
    const at = new Date().toISOString();
    job.urlsFailed += 1;
    queueStore.stampLinkFailed(link, at);
    // `at` travels with the answer so a page that was told about the refusal — rather than the one
    // that just paid for it — stamps the time it really happened, not the time it got round to
    // drawing it. A reload mid-job is the case that matters: the refusal may be hours old.
    pushEvent(job, { link, url: "", at });
    return;
  }
  // `skipped` is reported separately from an unanswered clip: "Medal said no" and "we already knew
  // Medal had said no, and it hasn't been long enough to ask again" are different sentences, and the
  // second explains why a clip is still unavailable after pressing Fetch again.
  pushEvent(job, skipped ? { link, url: null, skipped: true } : { link, url: null });
}

/**
 * Asks the CDN for one clip's size and stores the answer.
 *
 * A url that isn't Medal's CDN is answered 0 without a request: the grid holds whatever the user
 * pasted, and a third-party link is not something to go probing. `probeSize` never throws either.
 *
 * `probed` says whether the size is *final*, and it's only true when the CDN actually stated one —
 * including a 0 it stated, because "asked, and there's nothing there" is a settled answer and it's
 * what stops the summary's "still counting" sign coming back for the same clip on every reload. A
 * probe that never got a file is reported with `probed: false` and written nowhere, so the next pass
 * — which may hold a fresher url — asks again.
 */
/** @param {AddJob} job @param {SizeTarget} target */
async function probeOne(job, target) {
  const answer = target.url && isAllowedVideoUrl(target.url) ? await probeSize(target.url, job.controller.signal) : 0;
  // A probe this job cancelled answers null, and recording that as "asked, and there's no answer"
  // would settle the clip for good: the next pass would skip it, and it would never be measured.
  if (job.aborted && answer === null) return;
  // A probe that lands after the job stopped is not an answer the job owes: writing it would both
  // settle the clip and tell every polling tab about a size for a clip the user stopped at.
  if (!mayWrite(job)) return;

  const settled = answer !== null;
  const update = { link: target.link, size: settled ? answer : 0, probed: settled };
  // `stampSizes` ignores an unprobed zero, so a failed probe writes nothing at all, and it only ever
  // updates a card already on the grid, so a probe that lands after "Clear queue" is harmless.
  queueStore.stampSizes([update]);
  if (!job.discard) pushEvent(job, update);
}

// ---- Writing into the grid ----

/**
 * Stores a batch of answers and reports each one, in the order the caller had them.
 *
 * The grid write is the whole reason this is a server job: a clip goes into the stored grid the
 * moment it's known, which is what lets a tab that closed mid-job (or never existed) still find it
 * there on the next load.
 *
 * `records` may hold refusals (`{ link, failed: true }`) as well as clips, so the two kinds come back
 * to a page interleaved the way they were pasted rather than in two blocks.
 *
 * `contributed`, when given, collects the clip keys this batch actually put on the grid — the profile
 * pump's cursor for putting its clips back in the finished scrape's order.
 */
/**
 * @param {AddJob} job
 * @param {ReadRecord[]} records
 * @param {Set<string> | null} [contributed]
 */
function insertCards(job, records, contributed = null) {
  if (!mayWrite(job)) return;

  // Nothing is dropped here. `addClips` is the one place that knows what's on the grid, and a
  // job-local dedupe would drop a clip the grid was about to accept and report it to pages as a
  // duplicate of itself. `job.keys` is still recorded, because it's what stops a clip a *profile*
  // contributed from being scraped again when someone pastes its link a minute later.
  const fresh = records.filter((record) => !record.failed);

  // The first batch of a job goes above everything already on the grid. Every batch after it goes
  // *behind the last clip of the batch before it* — adding each batch at the top would put a long
  // profile in reverse, page by page, because the second page would arrive above the first.
  // The empty branch spells its zeros out rather than being `{}`: destructuring three names off a
  // union with an empty member doesn't type, and naming them is no less clear.
  const { added = 0, dropped = 0, inserted = [] } = fresh.length
    ? queueStore.addClips(fresh, job.lastLink ? { at: "start", after: job.lastLink } : { at: "start" })
    : { added: 0, dropped: 0, inserted: /** @type {import("../queue/cards.js").Card[]} */ ([]) };
  job.added += added;
  // Valid clips the grid's cap refused. Reported the way the queue route reports its own drops,
  // because a queue that quietly stops growing looks like the app losing clips at random.
  job.dropped += dropped;
  if (inserted.length) job.lastLink = inserted[inserted.length - 1].link;

  const stored = new Map(inserted.map((card) => [clipKey(card.link), card]));
  for (const card of inserted) {
    const key = clipKey(card.link);
    if (key) job.keys.add(key);
    // Only the clips this batch actually put on the grid (see `contributed` in readProfile).
    if (contributed) contributed.add(key);
    // A copy: the grid's own cards are live objects, and handing one to a page would let that page
    // write through it into the store.
    pushEvent(job, { link: card.link, clip: { ...card } });
    enqueueWork(job, card);
  }

  for (const record of records) {
    if (stored.has(clipKey(record.link))) continue;
    // A clip the grid already held isn't reported as new: the page has it, and asking it to draw a
    // second card for a clip it's already drawing is how a paste ends up with two tiles.
    pushEvent(job, record.failed ? { link: record.link, failed: true } : { link: record.link, duplicate: true });
  }
}

/**
 * Queues whatever a newly-stored card still owes: a link if it has none, a size if it has one and no
 * final answer.
 *
 * This is the edge between the pumps, and it's the reason the pipeline doesn't need a page in the
 * middle.
 */
/** @param {AddJob} job @param {import("../queue/cards.js").Card} card */
function enqueueWork(job, card) {
  if (card.url) {
    if (!card.probed) enqueueSize(job, card.link, card.url);
    return;
  }
  enqueueUrl(job, card.link, card);
}

/** Queues a clip page for one disguised clip. Returns whether it was new work. */
/** @param {AddJob} job @param {string} link @param {ClipMarks | null} [state] */
function enqueueUrl(job, link, state) {
  const id = clipIdFrom(link);
  if (!id || job.urlIds.has(id)) return false;
  job.urlIds.add(id);
  // Seeded from the card the store just accepted, rather than re-scanning the grid for it: the walk
  // reads this before spending a page, and the card is the freshest answer there is.
  job.gridState.set(id, { url: state?.url || "", linkFailed: Boolean(state?.linkFailed), linkFailedAt: state?.linkFailedAt || "" });
  job.urls.push(link);
  wake(job);
  return true;
}

/** Queues a size probe for one clip whose url is known. */
/** @param {AddJob} job @param {string} link @param {string} url */
function enqueueSize(job, link, url) {
  const key = clipKey(link);
  if (!key || job.sizeKeys.has(key)) return false;
  job.sizeKeys.add(key);
  job.sizes.push({ link, url });
  wake(job);
  return true;
}

/** @param {AddJob} job @param {AddEvent} event */
function pushEvent(job, event) {
  job.events.push(event);
}

// ---- Starting, joining and stopping ----

/** @returns {AddJob} */
function newJob() {
  const job = store.createJob(randomBytes(12).toString("hex"));
  job.state = "running";
  // The four queues and their cursors — each pump advances only its own.
  job.profiles = [];
  job.clips = [];
  job.urls = [];
  job.sizes = [];
  job.profileCursor = 0;
  job.clipCursor = 0;
  job.urlCursor = 0;
  job.sizeCursor = 0;
  // Live workers. The job is only over when this is zero *and* every cursor has caught up.
  job.active = 0;
  // The same count split by the two pumps whose work outlives its cursor. A cursor catches up the
  // moment its last item is *handed* to a worker, so on its own it can't tell "nothing left to do"
  // from "everything outstanding is in flight" — and `phaseOf` needs that difference.
  job.activeByPhase = { resolving: 0, sizing: 0 };
  job._waiters = [];
  // Set by `settle` the moment the work runs out, which is what lets a late POST start a fresh job
  // rather than append to one whose pumps have given up.
  job.closed = false;
  job.aborted = false;
  // Which limit ended the job, if one did: "count" or "time".
  job.stopped = null;
  job.error = "";

  // Clip keys and clip ids the job has been asked about, so a reload or a second tab can't make it
  // pay for one clip twice. `urlIds` and `sizeKeys` are the same idea one stage down: a clip only
  // ever owes one page and one probe.
  job.keys = new Set();
  job.profileKeys = new Set();
  job.urlIds = new Set();
  job.sizeKeys = new Set();
  // What the stored grid says about clips this job has been asked about, read as they arrive rather
  // than per clip: the walk would otherwise scan the whole grid for every link it works through.
  job.gridState = new Map();

  // Answers waiting for the links ahead of them to arrive, as `link index -> record`, and the next
  // index the grid is owed — which is what makes the flush run contiguous.
  job.clipBuffer = new Map();
  job.clipNext = 0;

  job.events = [];
  job.read = 0;
  job.added = 0;
  job.failed = 0;
  job.dropped = 0;
  job.urlsFailed = 0;
  // The last card this job put on the grid: the cursor the next batch is added behind, which keeps a
  // long profile in page order rather than in reverse by page.
  job.lastLink = "";

  job.controller = new AbortController();
  job.startedAt = Date.now();
  // Not registered here — `startAddJob` does that, once the job has work in it.
  return job;
}

/**
 * Puts one link on the job's queues, and returns whether that was new work.
 *
 * A profile link goes to the profile pump. A clip link goes to the scrape pump — unless the grid
 * already holds it without a url and the caller is asking again about a refusal, in which case it
 * goes straight to the page walk: re-scraping it from scratch would pay for a clip page the walk is
 * about to pay for anyway, and would lose the metadata the card already has.
 */
/** @param {AddJob} job @param {string} link @param {{ force?: boolean }} [options] */
function routeLink(job, link, { force = false } = {}) {
  const name = profileNameFrom(link);
  if (name) {
    const key = `profile:${name.toLowerCase()}`;
    if (job.profileKeys.has(key)) return false;
    job.profileKeys.add(key);
    job.profiles.push(link);
    return true;
  }

  const key = clipKey(link);
  if (!key) return false;
  const id = clipIdFrom(link);
  const known = id ? job.gridState.get(id) : null;

  // Already known — either this job queued it a moment ago, or the grid is holding a card for it
  // from an earlier job or an earlier page of this profile's read. Either way a fresh scrape would
  // be a Medal request spent on a clip we already have. What it may still owe is a page: a card
  // without a url is a disguised clip, and the walk is the job for that.
  if (job.keys.has(key) || known) {
    if (!known) return false;
    if (known.url) {
      // A card with a url that was never measured is a clip an earlier job ran out of time on, not a
      // finished one. Re-asking about it is the user's way of finishing it, and the probe is a 2 KB
      // range request, so paying it again is cheap; a measured card is left exactly as it is.
      if (known.probed || known.size) return false;
      return enqueueSize(job, link, known.url);
    }
    // The clip has already been down this road once in this job, so the one-ask-per-clip rule has to
    // be lifted for a forced re-ask or the button would do nothing at all.
    if (force && id) job.urlIds.delete(id);
    return enqueueUrl(job, link, known);
  }

  job.keys.add(key);
  job.clips.push(link);
  return true;
}

/**
 * Adds the links a joining caller holds to the job's queues. Returns how many were new.
 *
 * Only ever called on a job that hasn't closed, so there's always a pump that will be handed the
 * link — `wake` is what lets a pump that had run dry look again.
 *
 * A joined link sits at the end of its queue, so it lands in the grid after the links it joined
 * rather than in the middle of them: the two callers' pastes are different pastes, and interleaving
 * them would be worse than sequencing them.
 */
/** @param {AddJob} job @param {string[]} links @param {{ force?: boolean }} [options] */
function appendLinks(job, links, { force = false } = {}) {
  let added = 0;
  // How many of them were Medal links at all. It's what lets a refusal say "those aren't links"
  // rather than "there's nothing left to do" about a paste that was nothing but typos.
  let usable = 0;
  // Before routing, so a forced re-ask sees the cleared marks: the walk reads the stored marks to
  // decide whether a clip is owed a page. If the new attempt fails too, `recordUrl` stamps a fresh
  // one with a fresh time.
  if (force) queueStore.clearLinkFailed(links);
  for (const [id, state] of queueStore.linkStateById(links)) job.gridState.set(id, state);
  for (const pasted of links) {
    // `clipKey` can't be the test here: it falls back to the link's own path so that links with no
    // clip id still dedup against themselves, which means every non-empty string has a key. Counting
    // on it made someone else's site "a usable link", and a paste of nothing but those started a job
    // that answered 202 and then failed one clip per line.
    if (!looksLikeMedalLink(pasted)) continue;
    // Rewritten before anything reads it: the test above is deliberately lenient about the scheme and
    // the host's case, and every consumer below is deliberately strict about both.
    const link = canonicalizeMedalLink(pasted);
    usable += 1;
    if (routeLink(job, link, { force })) added += 1;
  }
  if (added) wake(job);
  return { added, usable };
}

/**
 * Queues whatever the *stored grid* still owes, so a page can ask for catch-up without naming it.
 *
 * This is the sweep a page asks for when it has just drawn a grid it didn't build — a reload, a
 * sibling tab's announcement, a resumed batch. Those cards may still owe a clip page (a disguised
 * clip nobody reached) or a size (a probe that died with the tab that asked for it), and nothing else
 * in the app will ever go back for them.
 *
 * The retry rule is applied here rather than in the store: a clip Medal refused this morning is not
 * owed another clip page, and the store has no business knowing that.
 *
 * `job.gridState` is seeded for everything found, so a link pasted a minute after a sweep is routed
 * as a known card rather than scraped from scratch.
 */
/** @param {AddJob} job */
function enqueueSweep(job) {
  const { urls, sizes } = queueStore.outstandingTargets();
  let added = 0;

  for (const target of sizes) {
    const id = clipIdFrom(target.link);
    if (id && !job.gridState.has(id)) job.gridState.set(id, { url: target.url, linkFailed: false, linkFailedAt: "" });
    if (enqueueSize(job, target.link, target.url)) added += 1;
  }
  for (const card of urls) {
    if (!linkIsChasable(card)) continue;
    if (enqueueUrl(job, card.link, card)) added += 1;
  }
  return added;
}

/**
 * Queues `links` on the running job, or starts one if there isn't one.
 *
 * Joining rather than refusing is what makes a reload and a second tab free: both arrive holding
 * links the job is already working through, and a refusal would read as a failure to a page that has
 * done nothing wrong. Only links the job hasn't already queued are added, so a reload doesn't double
 * the work.
 *
 * Returns `{ ok, job, joined, added }` — `added` is how many links the job didn't already have.
 *
 * `force` means "ask Medal again even for a clip it has already refused". It's the user pressing
 * "ask again" on a refused card.
 *
 * `sweep` means "and finish whatever the stored grid still owes" — see `enqueueSweep`. It's what a
 * page asks for after drawing a grid it didn't build.
 */
/**
 * @param {unknown} links
 * @param {{ force?: boolean, sweep?: boolean }} [options]
 * @returns {{ ok: true, job: AddJob, joined: boolean, added: number }
 *   | { ok: false, reason: "stopping" | "empty" | "nothing-new" }}
 */
export function startAddJob(links, { force = false, sweep = false } = {}) {
  const wanted = [...new Set((Array.isArray(links) ? links : []).map((link) => String(link || "").trim()).filter(Boolean))];

  // Asked to stop: a job started now would be cancelled before it could store anything, so refuse it
  // the same way a full server would.
  if (lifecycle.isShuttingDown()) {
    log.warn("add refused, server is stopping", { links: wanted.length });
    return { ok: false, reason: "stopping" };
  }

  // A sweep with no links is a real request — "finish the grid" — so the empty-paste refusal only
  // applies when there's nothing the sweep could do either.
  if (!wanted.length && !sweep) return { ok: false, reason: "empty" };

  // `closed` matters here: a job whose work has run out is still `running` for the few microtasks it
  // takes its pumps to notice, and appending to one of those would be links nobody is going to read.
  const existing = store.running();
  if (existing && !existing.closed) {
    const { added } = appendLinks(existing, wanted, { force });
    const swept = sweep ? enqueueSweep(existing) : 0;
    log.debug("add joined", { job: existing.id, links: wanted.length, added, swept });
    return { ok: true, job: existing, joined: true, added: added + swept };
  }

  const job = newJob();
  const { added: queued, usable } = appendLinks(job, wanted, { force });
  // Profiles are read one at a time, and each batch lands behind the one before it, so the first
  // profile listed would end up on top. Reversing the queue puts the *last* line of the paste at the
  // top of the grid instead, which is where a user looks first: the profile at the bottom of the box
  // is the one they were most recently reading. Clip links keep their pasted order.
  job.profiles.reverse();
  const swept = sweep ? enqueueSweep(job) : 0;
  // Two different refusals, and the page has to be able to tell them apart: nothing in the paste was
  // a Medal link at all (a typo the user should hear about), versus links that are all already
  // finished (a fetch that simply had nothing left to do). A sweep that found nothing owed is the
  // second kind.
  if (!queued && !swept) {
    log.debug("add refused", { links: wanted.length, usable, sweep });
    return { ok: false, reason: usable || sweep ? "nothing-new" : "empty" };
  }

  // Registered only once there's work in it, so a refused request can't leave a running job in the
  // registry for the next caller to join.
  store.add(job);
  log.info("add started", { job: job.id, profiles: job.profiles.length, clips: job.clips.length, swept: swept || undefined });
  // Deliberately not awaited: the job outlives the request that started it. Kept on the job so
  // `shutdownJobs` can wait for it to notice the cancel.
  job.settled = runAdd(job);
  return { ok: true, job, joined: false, added: queued + swept };
}

/**
 * Marks the job cancelled.
 *
 * Cancellation is cooperative: a pump notices between items, and a fetch already in flight runs to
 * the end of that fetch because there's no un-paying for it. The profile walk is the one place a
 * real signal goes, because a cancel landing a whole page (and up to a thirty-second sign-up
 * backoff) late is a cancel nobody can see.
 *
 * Running to the end of a fetch is not the same as keeping its answer. Once a job has stopped, the
 * answers that arrive late write nothing — see `mayWrite`. A Cancel means "stop", and a clip that
 * quietly appears a second after the user pressed it is a Cancel that didn't work; the clips that
 * landed *before* the press stay, because those are the ones the user was looking at.
 *
 * `discard` is a different question, and the two must not be collapsed into one flag. "Stop" is what
 * a Cancel means, and it leaves the grid alone. "The grid you were writing into has been emptied" is
 * what a clear means, and it also throws away what the job had already put there, so that a tab still
 * polling can't draw the deleted clips again. Only `cancelRunningJobs` passes it.
 */
/**
 * @param {string} id
 * @param {{ discard?: boolean }} [options]
 * @returns {AddJob | null}
 */
function cancelJob(id, { discard = false } = {}) {
  const job = store.find(id);
  if (!job || job.state !== "running") return null;

  job.aborted = true;
  if (discard) dropCards(job);
  job.controller.abort();
  finish(job, { cancelled: true });
  log.info("add cancelled", { job: job.id, added: job.added, read: job.read });
  return job;
}

/**
 * Throws away everything a job has put on the page's behalf, and marks it as thrown away.
 *
 * The clips were going out to pages in the event log as well as into the grid, so emptying the grid
 * isn't enough on its own: a tab that's still polling would draw them again. `added` goes with them
 * because "Added 400 clips" over an empty grid is a sentence the user can see is untrue.
 */
/** @param {AddJob} job */
function dropCards(job) {
  job.discard = true;
  job.added = 0;
}

/** @param {string} id */
export function findJob(id) {
  return store.find(id);
}

/** @param {string} id */
export function cancelAddJob(id) {
  return cancelJob(id);
}

/**
 * Stops every running job, because the grid they were working for has gone away.
 *
 * "Clear queue" is the caller. An add job spends a Medal request per clip and writes the clips into
 * the stored grid, so once the grid is empty there is nothing left to be useful about it — it is
 * buying clips the user has just deleted.
 *
 * It can't be left to the tab that started the job, which is what the page's Cancel button does: a
 * page only ever stops a job it owns, and the tab that started this one may be closed, or may be a
 * second tab that never sees the clear. The server is the only place that knows the grid is gone.
 *
 * Unlike a page's Cancel, this also sets `discard`.
 *
 * A job that finished a moment before the clear gets the same treatment even though there's nothing
 * to stop. It's still addressable, so a tab that never saw the clear polls it and is handed the whole
 * event log — which is the re-add, arriving through a job that can no longer be cancelled.
 *
 * Returns how many jobs were stopped, so a caller can log the fact without reaching into the
 * registry itself.
 */
export function cancelRunningJobs() {
  let cancelled = 0;
  for (const job of [...store.all()]) {
    if (cancelJob(job.id, { discard: true })) cancelled += 1;
    else dropCards(job);
  }
  return cancelled;
}

/**
 * Stops every add job for shutdown and resolves once they have stopped.
 *
 * Cancellation is cooperative, so this waits on the job's own promise rather than just flipping the
 * flag. A job that ignores the signal is still bounded by the caller's shutdown deadline.
 */
export const shutdownJobs = lifecycle.shutdownJobs;

// Test hook: how many add jobs are still running. A case that ends while one is in flight would
// otherwise hand the next case a job it never asked for.
export function activeAddJobCount() {
  return store.activeCount();
}

// Test hook: forget every job so cases do not leak into each other.
export function resetAddJobs() {
  store.clear();
}
