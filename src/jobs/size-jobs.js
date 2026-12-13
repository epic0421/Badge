// Resumable size probing.
//
// A clip's file size costs a range request against Medal's CDN, and a collection of a few hundred
// un-sized clips costs a few hundred of them. That used to happen inside the page — a pump pulled 150
// clips at a time out of a queue, POSTed them to `/sizes`, and drew each answer as it streamed back —
// so a reload threw away every request already paid for and started the queue again from the top.
//
// Now the server works the queue on its own clock: it keeps going with no page attached, it writes
// each size into the stored grid the moment it's known (`collectionStore.stampSizes`), and a page finds
// out how far it has got by asking. That's the whole file.
//
// The registry and the finished-job sweep live in ./job-store.js.
//
// A page's answer is one JSON object:
//   { job, state, running, total, done, sizes: [ { link, size, probed }, … ] }
//
// `sizes` is only what has landed since the caller last asked (it passes back the `done` from its last
// poll), so a page that has been watching pays for the answers it hasn't seen; a page that just
// reloaded, which sends no `seen`, is handed the whole list.
//
// The job writes the sizes into the grid itself *and* echoes them. The write is what makes the work
// survive; the echo is what lets the page that started the job draw them without waiting for the next
// read of the collection.

import { randomBytes } from "node:crypto";

import { createJobStore } from "./job-store.js";
import { createJobLifecycle } from "./job-lifecycle.js";
import { drainQueue, stopAtLimit } from "./job-queue.js";
import { collectionStore } from "../collection/store.js";
import { probeSize } from "../cdn/size.js";
import { isAllowedVideoUrl } from "../cdn/client.js";
import { clipKey } from "../../shared/medal-links.js";
import { MAX_JOB_MS } from "../../shared/link-walk-limits.js";
import { createLogger } from "../log.js";

const log = createLogger("sizes");

// A size probe is one range request that returns 206 and a couple of kilobytes, so this can be much
// wider than anything that fetches a Medal page. It's the number the old `POST /sizes` used.
const MAX_PARALLEL_PROBES = 32;

const isRunning = (job) => job.state === "running";
const store = createJobStore({ isRunning });

// The shared shutdown gate: refuses new jobs once the process is stopping, and waits for the
// running ones to notice. See ./job-lifecycle.js for why that's one place.
const lifecycle = createJobLifecycle({
  store,
  isRunning,
  cancel: (job) => cancelSizeJob(job.id),
  log,
  noun: "size passes",
});

/** Whichever size job is running right now, for a `GET /sizes` with no job id. */
export function runningJob() {
  return store.running();
}

/**
 * The job's state as one JSON object — the only way a page learns how it's going.
 *
 * `seen` is how many answers the caller says it already holds, and `sizes` is what has landed since.
 * It's an optimisation and nothing else: leave it off and the reply is the whole list from the
 * beginning, which is what a page that has lost its grid has to send.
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
    total: job.queue.length,
    done: job.results.length,
    sizes: job.results.slice(from),
    // Which limit ended the job, when it ran into one. It's the difference between a pass that covered
    // every clip and one that gave up part way, and a page that can't tell them apart tells the user
    // the remaining clips are unmeasurable when they were never asked about.
    ...(job.stopped ? { stopped: job.stopped } : {}),
    // `joined`, when the caller is the POST that started or joined this job: it's the only thing that
    // lets a page tell "my job" from "someone else's".
    ...extra,
  };
}

function finish(job, result = {}) {
  if (job.state !== "running") return;
  job.state = result.cancelled ? "cancelled" : "finished";
  job.result = result;
  job.finishedAt = Date.now();

  log.at(result.error ? "warn" : "info", "size pass finished", {
    job: job.id,
    total: job.queue.length,
    probed: job.probed,
    unknown: job.unknown,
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
 * Marks the job cancelled.
 *
 * Cancellation is cooperative: a worker notices between probes, and a probe already in flight runs to
 * the end of that request — it's paid for either way, and its size is still worth storing.
 */
function cancelJob(id) {
  const job = store.find(id);
  if (!job || job.state !== "running") return null;

  job.aborted = true;
  finish(job, { cancelled: true });
  log.info("size pass cancelled", { job: job.id, done: job.results.length, total: job.queue.length });
  return job;
}

/**
 * Works through the job's queue, storing each size into the grid as it lands.
 *
 * The cursor, the time limit and the worker pool are shared with the other queue-shaped jobs (see
 * ./job-queue.js); what's here is only what one probe is worth.
 */
async function runJob(job) {
  const { status, error } = await drainQueue(job, job.queue, {
    limit: MAX_PARALLEL_PROBES,
    worker: (_index, target) => probeOne(job, target),
    maxMs: MAX_JOB_MS,
    onStopped: (reason) => stopAtLimit(job, reason, log, "size pass", job.queue.length),
  });

  if (status === "finished") finish(job);
  else if (status === "failed") fail(job, error);
}

/**
 * Asks the CDN for one clip's size, stores the answer, and reports it.
 *
 * A url that isn't Medal's CDN is answered 0 without a request: the grid holds whatever the user
 * pasted, and a third-party link is not something to go probing. `probeSize` never throws either, so
 * there's no error path here beyond counting.
 *
 * `probed` says whether the clip's size is *final*, and it's only true when the CDN actually stated
 * one — including a 0 it stated, because "asked, and there's nothing there" is a settled answer and
 * it's what stops the summary's "still counting" sign coming back for the same clip on every reload.
 * A probe that never got a file (a dropped connection, or a 403/404 off an expired signed link) is
 * not settled: it's reported with `probed: false` and written nowhere, so the next pass — which may
 * hold a fresher url — asks again. Settling it on the failure would leave the clip permanently short
 * in the collection's total with nothing left to retry it.
 */
async function probeOne(job, target) {
  const answer = target.url && isAllowedVideoUrl(target.url) ? await probeSize(target.url, job.controller.signal) : 0;
  // A probe this job cancelled answers null, and recording that as "asked, and there's no answer"
  // would settle the clip for good: the next pass would skip it, and it would never be measured. A
  // real answer is still worth storing — it's paid for either way.
  if (job.aborted && answer === null) return;

  const settled = answer !== null;
  const update = { link: target.link, size: settled ? answer : 0, probed: settled };
  if (settled) job.probed += 1;
  else job.unknown += 1;

  // The grid write is the whole reason this is a server job. A size goes into the stored grid the
  // moment it's known, which is what lets a tab that closed mid-pass still find the numbers there on
  // the next load. `stampSizes` ignores an unprobed zero, so a failed probe writes nothing at all.
  //
  // `stampSizes` only ever updates a card that is already on the grid, so a probe that lands after
  // "Clear queue" is harmless — the clip it names isn't there any more and the write is a no-op.
  // That's what makes this safe without a `job.discard` check like the lookup's; an insert here would
  // not be, so don't turn a stamp into an add.
  collectionStore.stampSizes([update]);
  // Pushed either way: `results.length` is the cursor every page's `?seen=` counts against, so a
  // clip that was asked about has to occupy a slot whether or not the answer was a size.
  job.results.push(update);
}

function createJob(targets) {
  const job = store.createJob(randomBytes(12).toString("hex"));
  job.state = "running";
  job.queue = [...targets];
  // Clip keys already queued, so a joining caller's list can't make the pass probe one clip twice.
  job.keys = new Set(targets.map((target) => clipKey(target.link)).filter(Boolean));
  job.cursor = 0;
  job.results = [];
  job.probed = 0;
  job.unknown = 0;
  job.aborted = false;
  // Which limit ended the pass, if one did: "time". Null while it's running, absent from the snapshot
  // of a pass that simply finished.
  job.stopped = null;
  // One controller for the whole pass, so cancelling it is what stops the thirty-two in-flight range
  // requests rather than only the ones that hadn't started yet.
  job.controller = new AbortController();
  job.startedAt = Date.now();
  return store.add(job);
}

/**
 * Starts a pass over the clips that still need sizing, or joins the one already running.
 *
 * Joining rather than refusing is what makes a reload and a second tab free: both arrive holding links
 * the pass is already working through, and a refusal would read as a failure to a page that has done
 * nothing wrong. Only links the pass hasn't already queued are added, so a reload doesn't double the
 * work.
 *
 * `links` narrows the pass to those clips — that's how the page asks about one clip whose link just
 * landed. Leave it out and the pass covers every clip the grid holds that still owes a size, which is
 * what a reload wants.
 *
 * Returns `{ ok, job, joined, added }`, or `{ ok: false, reason }`.
 */
export function startSizeJob(links = null) {
  // Asked to stop: a pass started now would be cancelled before it could store anything, so refuse it
  // the same way a full server would.
  if (lifecycle.isShuttingDown()) {
    log.warn("size pass refused, server is stopping");
    return { ok: false, reason: "stopping" };
  }

  const existing = store.running();
  if (existing) {
    const added = appendLinks(existing, links);
    log.debug("size pass joined", { job: existing.id, links: links ? links.length : null, added });
    return { ok: true, job: existing, joined: true, added };
  }

  const targets = collectionStore.sizeTargets(links);
  if (!targets.length) return { ok: false, reason: "empty" };

  const job = createJob(targets);
  log.info("size pass started", { job: job.id, clips: job.queue.length });
  // Deliberately not awaited: the pass outlives the request that started it. Kept on the job so
  // `shutdownJobs` can wait for it to notice the cancel.
  job.settled = runJob(job);
  return { ok: true, job, joined: false, added: targets.length };
}

/**
 * Adds the clips a joining caller holds to the pass's queue. Returns how many were new.
 *
 * Only ever called on a running pass — `startSizeJob` starts a fresh job rather than reviving a
 * finished one — so there are always workers still reading the cursor, and a link pushed here is
 * picked up by whichever one comes back for its next probe. A caller can't slip in *after* the last
 * worker gave up either: the drain-to-finish sequence is microtasks all the way down, and a request
 * handler is a macrotask, so it cannot interleave there.
 *
 * A clip the grid no longer holds is skipped rather than queued: the pass would answer 0 for it, mark
 * it settled, and the next pass would skip it forever.
 *
 * `links` null means "whatever the grid owes now", which is the case that matters: a pass queued its
 * targets when it started, so a clip whose link landed *after* that isn't in its queue and would
 * never be measured. Re-asking the grid for what it owes is what catches those up.
 */
function appendLinks(job, links) {
  const wanted = collectionStore.sizeTargets(links ?? undefined);
  let added = 0;
  for (const target of wanted) {
    const key = clipKey(target.link);
    if (key && job.keys.has(key)) continue;
    if (key) job.keys.add(key);
    job.queue.push(target);
    added += 1;
  }
  return added;
}

export function findJob(id) {
  return store.find(id);
}

export function cancelSizeJob(id) {
  const job = cancelJob(id);
  if (job) job.controller.abort();
  return job;
}

/**
 * Stops every running pass, because the grid it was sizing has gone away.
 *
 * "Clear queue" is the caller. A pass spends a CDN request per clip and writes the answers into
 * the stored grid, so once the grid is empty there is nothing left to be useful about it.
 *
 * It can't be left to the tab that started the pass, which is what the page's Cancel button does: a
 * page only ever stops a pass it owns, and the tab that started this one may be closed, or may be a
 * second tab that never sees the clear. The server is the only place that knows the grid is gone.
 *
 * Returns how many passes were stopped, so a caller can log the fact without reaching into the
 * registry itself.
 */
export function cancelRunningJobs() {
  let cancelled = 0;
  for (const job of [...store.all()]) if (cancelSizeJob(job.id)) cancelled += 1;
  return cancelled;
}

/**
 * Stops every pass for shutdown and resolves once they have stopped.
 *
 * Cancellation is cooperative — a worker only notices between probes — so this waits on the pass's own
 * promise rather than just flipping the flag. A pass that ignores the signal is still bounded by the
 * caller's shutdown deadline.
 */
export const shutdownJobs = lifecycle.shutdownJobs;

// Test hook: how many passes are still running. A case that ends while one is in flight would
// otherwise hand the next case a pass it never asked for.
export function activeSizeJobCount() {
  return store.activeCount();
}

// Test hook: forget every job so cases do not leak into each other.
export function resetSizeJobs() {
  store.clear();
}
