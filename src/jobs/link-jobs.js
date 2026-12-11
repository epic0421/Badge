// Resumable clip-link jobs.
//
// Most of a profile's clips are ones Medal disguises, and each costs a whole clip page (~285 KB,
// ~7 a second) to unlock. That walk used to happen inside the page: `POST /resolve` streamed urls
// back and the page painted them in, which meant a reload threw the whole pass away and started
// paying for the same clip pages again — a thousand-clip profile re-bought minutes of pages because
// someone pressed refresh.
//
// So the walk runs on the server's clock, exactly like a profile scrape or a download batch: it
// keeps going when nobody is watching, it writes each url straight into the stored grid as it lands
// (`collectionStore.stampUrl`) so the answer outlives the tab that asked for it, and a page finds
// out how far it has got by asking.
//
// The registry and the finished-job sweep live in ./job-store.js. What's here is the walk itself
// and the shape of its answer.
//
// A page's answer is one JSON object:
//   { job, state, running, total, done, failed, unanswered, urls: [ { link, url }, … ] }
//
// `urls` is only what has arrived since the caller last asked (it passes back the `done` from its
// last poll), so a page that has been watching pays for the answers it hasn't seen and a page that
// just reloaded, which sends no `seen`, is handed the whole list.
//
// `urls` is sliced the same way whether the walk is running or over. It's tempting to send nothing
// once it's finished — every url is already in the stored grid, so a page that comes back late could
// read them off `/collection` — and that's wrong in one case that happens constantly: the page that
// *started* the walk. Its own cards don't have the urls; the server wrote them into its copy of the
// grid. If the walk finishes between that page's POST and its first poll, an empty answer means it
// never learns what it just paid for, and its cards sit saying "getting link…" over clips that are
// perfectly downloadable. The `seen` echo is what keeps the bytes down: a watcher is only ever sent
// the answers it hasn't reported.

import { randomBytes } from "node:crypto";

import { createJobStore } from "./job-store.js";
import { collectionStore } from "../collection/store.js";
import { clipPageUrl } from "../medal/clip-url.js";
import { MAX_PARALLEL_URL_LOOKUPS } from "../medal/records.js";
import { clipIdFrom } from "../../shared/medal-links.js";
import { createLogger } from "../log.js";

const log = createLogger("links");

const store = createJobStore({ isRunning: (job) => job.state === "running" });

/**
 * Set once the process has been asked to stop: refuses new walks (see `startLinkJob`) and makes
 * `shutdownJobs` idempotent, so a second SIGTERM doesn't restart the wait.
 */
let shuttingDown = false;

/** Whichever walk is running right now, for a `GET /links` with no job id. */
export function runningJob() {
  return store.running();
}

/**
 * The walk's state as one JSON object — the only way a page learns how it's going.
 *
 * `seen` is how many answers the caller says it already holds, and `urls` is what has arrived since.
 * It's an optimisation and nothing else: leave it off and the reply is the whole list from the
 * beginning, which is what a page that has lost its grid has to send.
 *
 * `failed` and `unanswered` are counted by the job rather than by the caller because a page that
 * reloaded mid-walk has no memory of the answers it missed, and "N clips couldn't be read" is a
 * sentence it still owes the user.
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
    failed: job.failed,
    unanswered: job.unanswered,
    urls: job.results.slice(from),
    // `joined`, when the caller is the POST that started or joined this walk: it's the only thing
    // that lets a page tell "my walk" from "someone else's".
    ...extra,
  };
}

function finish(job, result = {}) {
  if (job.state !== "running") return;
  job.state = result.cancelled ? "cancelled" : "finished";
  job.result = result;
  job.finishedAt = Date.now();

  log.at(result.error ? "warn" : "info", "link fetch finished", {
    job: job.id,
    total: job.links.length,
    resolved: job.results.length - job.failed - job.unanswered,
    failed: job.failed,
    unanswered: job.unanswered,
    cancelled: Boolean(result.cancelled),
    error: result.error || undefined,
    ms: job.startedAt ? Date.now() - job.startedAt : undefined,
  });
}

function fail(job, message) {
  finish(job, { error: message });
}

/**
 * Marks the walk cancelled.
 *
 * Cancellation is cooperative: a worker notices between clips, and a clip already inside its page
 * fetch runs to the end of that fetch — the page is paid for either way, and its url is still worth
 * stamping into the grid.
 */
function cancelJob(id) {
  const job = store.find(id);
  if (!job || job.state !== "running") return null;

  job.aborted = true;
  finish(job, { cancelled: true });
  log.info("link fetch cancelled", { job: job.id, done: job.results.length, total: job.links.length });
  return job;
}

/**
 * Works through the job's queue, stamping each answer into the stored grid as it lands.
 *
 * The queue is read through a shared cursor rather than snapshotted, because `appendLinks` extends
 * it while the walk runs: a second tab, or this tab after a reload, adds the clips it's holding
 * without starting a second walk over the ones already in progress.
 *
 * One worker per lookup slot, and the slot count is the one `resolveLinks` uses — both walk the same
 * rate-limited page, so two walkers each at the limit would be double the traffic Medal allows.
 */
async function runWalk(job) {
  const worker = async () => {
    while (!job.aborted) {
      // Checked before advancing, not after: a worker that finds nothing must leave the cursor where
      // it is, or a link appended afterwards sits at an index every worker has already stepped over.
      if (job.cursor >= job.links.length) return;
      const link = job.links[job.cursor];
      job.cursor += 1;
      record(job, link, await resolveOne(link));
    }
  };

  try {
    await Promise.all(Array.from({ length: MAX_PARALLEL_URL_LOOKUPS }, worker));
    // A cancelled walk has already been closed out; do not resurrect it.
    if (!job.aborted) finish(job);
  } catch (error) {
    if (!job.aborted) fail(job, error?.message || "Link fetch failed.");
  }
}

/**
 * One clip page, answered three ways, because the three mean different things downstream:
 *
 *   a url   — here it is; it goes into the grid.
 *   `""`    — Medal was asked and refused. Permanent; the page marks the card "unavailable" and
 *             stops chasing it.
 *   `null`  — nobody answered (Medal unreachable, the fetch threw). That says nothing about the
 *             clip, so a page that marked it unavailable would refuse to retry a clip that was fine
 *             all along — which is what a server restart mid-profile would do to the tail of a
 *             thousand-clip list.
 */
async function resolveOne(link) {
  const id = clipIdFrom(link);
  if (!id) return "";
  try {
    // The page, never the cheap redirect endpoint: for a batch it almost always points at Medal's
    // share re-encode rather than the clip itself, so asking for the page straight away skips a
    // wasted request every time. `clipPageUrl` rather than `realVideoUrl` because this caller has
    // to keep a refusal and a dropped fetch apart. See ../medal/clip-url.js.
    return await clipPageUrl(id);
  } catch {
    return null;
  }
}

/**
 * One answer, in one place: counted, echoed to pages, and written into the grid.
 *
 * The grid write is the whole reason this is a server job. A url costs a clip page to obtain, so the
 * moment it's known it goes into the stored card — which is what lets a tab that closed mid-walk (or
 * never existed) still find the clip resolved on the next load.
 *
 * A refusal is deliberately *not* written into the grid. "Medal won't hand this clip over" is a
 * verdict the page records as `linkFailed` on the card it pushes; a blank stamped into a card would
 * read as "no url yet" and be chased again. A refusal nobody recorded is therefore re-attempted on
 * the next load, which costs one clip page and is the better of the two mistakes.
 */
function record(job, link, url) {
  job.results.push({ link, url });
  if (url) collectionStore.stampUrl(link, url);
  else if (url === "") job.failed += 1;
  else job.unanswered += 1;
}

function createJob(links) {
  const job = store.createJob(randomBytes(12).toString("hex"));
  job.state = "running";
  job.links = [...links];
  // Clip ids already queued, so a joining caller's list can't make the walk pay for one clip twice.
  job.ids = new Set(links.map((link) => clipIdFrom(link)).filter(Boolean));
  job.cursor = 0;
  job.results = [];
  job.failed = 0;
  job.unanswered = 0;
  job.aborted = false;
  job.startedAt = Date.now();
  return store.add(job);
}

/**
 * Queues `links` on the running walk, or starts one if there isn't one.
 *
 * Joining rather than refusing is what makes a reload and a second tab free: both arrive holding
 * clips the walk is already working through, and a refusal would read as a failure to a page that
 * has done nothing wrong. Only links the walk hasn't already queued are added, so a reload doesn't
 * double the work.
 *
 * Returns `{ ok, job, joined, added }` — `added` is how many links the walk didn't already have.
 */
export function startLinkJob(links) {
  const wanted = [...new Set((Array.isArray(links) ? links : []).map((link) => String(link || "").trim()).filter(Boolean))];

  // Asked to stop: a walk started now would be cancelled before it could stamp anything, so refuse
  // it the same way a full server would.
  if (shuttingDown) {
    log.warn("link fetch refused, server is stopping", { links: wanted.length });
    return { ok: false, reason: "stopping" };
  }

  if (!wanted.length) return { ok: false, reason: "empty" };

  const existing = store.running();
  if (existing) {
    const added = appendLinks(existing, wanted);
    log.debug("link fetch joined", { job: existing.id, links: wanted.length, added });
    return { ok: true, job: existing, joined: true, added };
  }

  const job = createJob(wanted);
  log.info("link fetch started", { job: job.id, links: job.links.length });
  // Deliberately not awaited: the walk outlives the request that started it. Kept on the job so
  // `shutdownJobs` can wait for it to notice the cancel.
  job.settled = runWalk(job);
  return { ok: true, job, joined: false, added: wanted.length };
}

/**
 * Adds the links a joining caller holds to the walk's queue. Returns how many were new.
 *
 * Only ever called on a running walk — `startLinkJob` starts a fresh job rather than reviving a
 * finished one — so there are always workers still reading the cursor, and a link pushed here is
 * picked up by whichever one comes back for its next clip. A caller can't slip in *after* the last
 * worker gave up either: the drain-to-finish sequence is microtasks all the way down, and a request
 * handler is a macrotask, so it cannot interleave there.
 */
function appendLinks(job, links) {
  let added = 0;
  for (const link of links) {
    const id = clipIdFrom(link);
    if (id && job.ids.has(id)) continue;
    if (id) job.ids.add(id);
    job.links.push(link);
    added += 1;
  }
  return added;
}

export function findJob(id) {
  return store.find(id);
}

export function cancelLinkJob(id) {
  return cancelJob(id);
}

/**
 * Stops every walk for shutdown and resolves once they have stopped.
 *
 * Cancellation is cooperative — a worker only notices between clips, and a clip already inside its
 * page fetch runs to the end of that fetch — so this waits on the walk's own promise rather than
 * just flipping the flag. A walk that ignores the signal is still bounded by the caller's shutdown
 * deadline.
 */
export async function shutdownJobs() {
  if (shuttingDown) return;
  shuttingDown = true;

  const running = [...store.all()].filter((job) => job.state === "running");
  if (!running.length) return;

  log.info("stopping link fetches for shutdown", { jobs: running.length });
  for (const job of running) cancelJob(job.id);
  await Promise.all(running.map((job) => job.settled.catch(() => {})));
}

// Test hook: how many walks are still running. A case that ends while one is in flight would
// otherwise hand the next case a walk it never asked for.
export function activeLinkJobCount() {
  return [...store.all()].filter((job) => job.state === "running").length;
}

// Test hook: forget every job so cases do not leak into each other.
export function resetLinkJobs() {
  store.clear();
}
