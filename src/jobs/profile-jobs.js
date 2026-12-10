// Resumable profile-scrape jobs.
//
// A profile fetch can run for a long time (a large profile walks Medal's clip feed page by page).
// If the browser made one blocking request and the tab was reloaded mid-fetch, everything collected
// so far was lost and the fetch did not resume. So the scrape runs detached from the request, exactly
// like a download job: it streams progress as it goes, any viewer can detach and re-attach, and the
// finished result is kept for a short while.
//
// The registry, the viewer handshake and the finished-job sweep live in ./job-store.js. What's here
// is the scrape itself and the shape of its lines.
//
// The wire format is newline-delimited JSON:
//   { status: "snapshot",  job, url, state, count, clips }    // first line, always
//   { status: "progress",  job, count, newClips }             // a page of clips just landed
//   { status: "result",    job, username, clips, note, error } // finished; full sorted list
//   { status: "cancelled", job, count }                       // stopped by the user
//
// `clips` is always "everything the job has" and `newClips` "only what just arrived", so a viewer
// that arrives halfway through is redrawn by the snapshot rather than by replaying what it missed.
// The result line carries the full list even though a viewer may have seen every clip in it: the
// scrape reads a big profile from both ends and then game by game, so pages arrive out of order
// and only the finished list is sorted newest-first.

import { randomUUID } from "node:crypto";

import { createJobStore } from "./job-store.js";
import { scrapeProfile } from "../medal/profile.js";
import { createLogger } from "../log.js";

const log = createLogger("profile");

const MAX_ACTIVE_JOBS = 4;

const store = createJobStore({ isRunning: (job) => job.state === "running" });

/**
 * Set once the process has been asked to stop: refuses new scrapes (see `startProfileJob`) and
 * makes `shutdownJobs` idempotent, so a second SIGTERM doesn't restart the wait.
 */
let shuttingDown = false;

function normalizeUrl(url) {
  return String(url || "").trim();
}

// The one running job already scraping this profile, if any. Used so a second
// request for the same profile joins the scrape in progress instead of starting a duplicate.
function runningJobFor(url) {
  const wanted = normalizeUrl(url);
  for (const job of store.all()) {
    if (job.state === "running" && job.url === wanted) return job;
  }
  return null;
}

// Whichever scrape is running right now, for a `GET /profile` with no job id —
// the same "attach to whatever's in flight" the download route offers.
export function runningJob() {
  return store.running();
}

function snapshotPayload(job) {
  return {
    status: "snapshot",
    job: job.id,
    url: job.url,
    state: job.state,
    count: job.collected.length,
    // A finished job's clips arrive on the result line that follows in the same tick, so there's
    // no reason to serialise a thousand of them twice for a page that comes back late.
    clips: job.state === "running" ? job.collected : [],
  };
}

/** The job's closing line, replayed to a viewer that attaches after the scrape already ended. */
function terminalPayload(job) {
  if (job.state === "cancelled") {
    return { status: "cancelled", job: job.id, count: job.collected.length };
  }
  return { status: "result", job: job.id, ...job.result };
}

const VIEWERS = { snapshot: snapshotPayload, terminal: terminalPayload };

function finish(job, result) {
  job.state = "finished";
  job.result = result;
  // The finished list is the sorted one, so a page attaching later gets it in the order the
  // collection is meant to read rather than the order the pages happened to arrive in.
  job.collected = Array.isArray(result.clips) ? result.clips : job.collected;
  job.finishedAt = Date.now();

  // A scrape that came back with an error is a warning; one that returned an empty list is not
  // (a profile with nothing public on it is a real answer), so it stays info with the note.
  log.at(result.error ? "warn" : "info", "profile fetch finished", {
    job: job.id,
    url: job.url,
    clips: job.collected.length,
    note: result.note || undefined,
    error: result.error || undefined,
    ms: job.startedAt ? Date.now() - job.startedAt : undefined,
  });

  store.broadcast(job, terminalPayload(job));
  store.endViewers(job);
}

function fail(job, message) {
  finish(job, { username: "", clips: [], note: "", error: message });
}

// Marks the job cancelled and stops the scrape at the next page boundary.
// Medal's fetcher has no external abort hook, so cancellation is cooperative:
// scrapeProfile checks the signal between pages and returns early.
function cancelJob(id) {
  const job = store.find(id);
  if (!job || job.state !== "running") return null;

  job.aborted = true;
  job.state = "cancelled";
  job.finishedAt = Date.now();
  log.info("profile fetch cancelled", { job: job.id, url: job.url, clips: job.collected.length });
  store.broadcast(job, terminalPayload(job));
  store.endViewers(job);
  return job;
}

async function runScrape(job) {
  try {
    const result = await scrapeProfile(job.url, {
      // Read between pages, so it must stay live rather than snapshot the flag.
      signal: { get aborted() { return job.aborted; } },
      // The scrape reports only the clips a page added, so the job stays the one place that knows
      // the whole list and can hand a complete snapshot to a viewer that arrives late.
      onProgress: (newClips) => {
        if (job.state !== "running") return;
        job.collected.push(...newClips);
        store.broadcast(job, {
          status: "progress",
          job: job.id,
          count: job.collected.length,
          newClips,
        });
      },
    });
    // A cancelled job has already ended its viewers; do not resurrect it.
    if (job.state === "running") finish(job, result);
  } catch (error) {
    if (job.state === "running") fail(job, error?.message || "Profile fetch failed.");
  }
}

function createJob(url) {
  const job = store.createJob(randomUUID());
  job.url = normalizeUrl(url);
  job.state = "running";
  job.collected = [];
  job.result = null;
  job.aborted = false;
  job.startedAt = Date.now();
  return store.add(job);
}

// Starts scraping `url` detached from any request, or joins the scrape already
// running for that profile. Returns { ok, job, joined }.
export function startProfileJob(url) {
  // Asked to stop: a scrape started now would be cancelled before it could report anything, so
  // refuse it the same way the capacity limit does.
  if (shuttingDown) {
    log.warn("profile fetch refused, server is stopping", { url: normalizeUrl(url) });
    return { ok: false, reason: "stopping" };
  }

  const existing = runningJobFor(url);
  if (existing) {
    // Joining is the normal path (a reload, a second tab), but it's worth one line: it's how you
    // tell a long scrape from several short ones when reading a container's log back.
    log.debug("profile fetch joined", { job: existing.id, url: existing.url });
    return { ok: true, job: existing, joined: true };
  }

  if (store.activeCount() >= MAX_ACTIVE_JOBS) {
    log.warn("profile fetch refused, at capacity", { url: normalizeUrl(url), limit: MAX_ACTIVE_JOBS });
    return { ok: false, reason: "too-many" };
  }

  const job = createJob(url);
  log.info("profile fetch started", { job: job.id, url: job.url, active: store.activeCount() });
  // Deliberately not awaited: the scrape outlives the request that started it. Kept on the job so
  // `shutdownJobs` can wait for it to notice the cancel.
  job.settled = runScrape(job);
  return { ok: true, job, joined: false };
}

/**
 * Attaches a response to a job: writes the current snapshot, then streams every
 * later event. Detaching (reload, navigating away) only drops this viewer.
 *
 * `joined` is passed by the POST route only, and only when this very request joined a scrape that
 * was already running. It has to be per-attach rather than a field on the job: the job doesn't know
 * or care how each viewer arrived, but the page does — a page that joined someone else's scrape must
 * not cancel it when it goes away.
 */
export function attach(job, response, { joined } = {}) {
  const viewers =
    joined === undefined
      ? VIEWERS
      : { snapshot: (job) => ({ ...snapshotPayload(job), joined }), terminal: VIEWERS.terminal };
  store.attach(job, response, viewers);
}

export function findJob(id) {
  return store.find(id);
}

export function cancelProfileJob(id) {
  return cancelJob(id);
}

/**
 * Stops every scrape for shutdown and resolves once they have stopped.
 *
 * Cancellation here is cooperative — `scrapeProfile` only notices between pages — so this waits on
 * the scrape's own promise rather than just flipping the flag. A scrape that ignores the signal for
 * one more page is still bounded by the caller's shutdown deadline.
 */
export async function shutdownJobs() {
  if (shuttingDown) return;
  shuttingDown = true;

  const running = [...store.all()].filter((job) => job.state === "running");
  if (!running.length) return;

  log.info("stopping profile fetches for shutdown", { jobs: running.length });
  for (const job of running) cancelJob(job.id);
  await Promise.all(running.map((job) => job.settled.catch(() => {})));
}

// Test hook: how many scrapes are still running. A case that ends while one is in flight would
// otherwise hand the next case a scrape it never asked for.
export function activeProfileJobCount() {
  return store.activeCount();
}

// Test hook: forget every job so cases do not leak into each other.
export function resetProfileJobs() {
  store.clear();
}
