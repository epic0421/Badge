// Resumable profile-scrape jobs.
//
// A profile fetch can run for a long time (a large profile walks Medal's clip feed page by page).
// If the browser made one blocking request and the tab was reloaded mid-fetch, everything collected
// so far was lost and the fetch did not resume. So the scrape runs detached from the request, exactly
// like a download job: it keeps whatever it has read, and a page asks it how far it's got.
//
// The registry and the finished-job sweep live in ./job-store.js. What's here is the scrape itself
// and the shape of its answer.
//
// A page's answer is one JSON object:
//   { job, url, state, count, clips, newClips, username, note, error }
//
// `clips` is everything the job has and `newClips` only what has arrived since the caller last
// asked, so a page that comes back halfway through is redrawn from `clips` while one that's been
// watching pays for the pages it hasn't seen yet rather than for all of them again — see
// `snapshotPayload` for how "since you last asked" is worked out.
//
// `username`, `note` and `error` are only filled in once the scrape is over. The clips arrive without
// their video urls (most of a profile's clips are disguised); the browser fills those in from
// a link job afterwards. The finished list is the sorted one, so a page that comes back late
// gets the order the queue is meant to read rather than the order the pages happened to
// arrive in.

import { randomUUID } from "node:crypto";

import { createJobStore } from "./job-store.js";
import { createJobLifecycle } from "./job-lifecycle.js";
import { scrapeProfile } from "../medal/profile.js";
import { createLogger } from "../log.js";

const log = createLogger("profile");

const MAX_ACTIVE_JOBS = 4;

const isRunning = (job) => job.state === "running";
const store = createJobStore({ isRunning });

// The shared shutdown gate: refuses new jobs once the process is stopping, and waits for the
// running ones to notice. See ./job-lifecycle.js for why that's one place.
const lifecycle = createJobLifecycle({
  store,
  isRunning,
  cancel: (job) => cancelJob(job.id),
  log,
  noun: "profile fetches",
});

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

// Whichever scrape is running right now, for a `GET /profile` with no job id — the same
// "tell me about whatever's in flight" the download route offers.
export function runningJob() {
  return store.running();
}

/**
 * The scrape's state as one JSON object — the only way a page learns how a fetch is going.
 *
 * `seen` is how many clips the caller says it already has: it passes back the `count` from its last
 * poll, and `newClips` is what has arrived since. A page that reloads sends no `seen` and so is
 * handed the whole list, which is exactly what a page that has lost its grid needs.
 *
 * While the scrape runs, only the unseen part is sent — a thousand-clip profile would otherwise be
 * re-serialised to every open tab on every poll. Once it's over, the whole list goes out
 * regardless: finishing is the moment the order becomes the one the queue is meant to read
 * (the scrape works from both ends of the feed and then game by game, so pages land out of order),
 * and a page holding 100 clips in arrival order has to be handed the sorted list rather than told
 * to keep what it guessed.
 */
export function snapshotPayload(job, seen = 0, extra = {}) {
  const done = job.state !== "running";
  const from = Number.isInteger(seen) && seen > 0 ? Math.min(seen, job.collected.length) : 0;
  return {
    job: job.id,
    url: job.url,
    state: job.state,
    // Spelled out alongside `state` rather than left to the caller to infer, because it's the field
    // the poller stops on (see public/js/lib/job-poll.js) and both job endpoints answer that
    // question the same way.
    running: job.state === "running",
    count: job.collected.length,
    clips: done ? job.collected : [],
    newClips: done ? [] : job.collected.slice(from),
    // A finished scrape also carries `username`, `note` and `error`, which the spread brings in.
    // `clips` is left out of the spread because the field above already carries the list, and it's
    // the one field a finished job holds twice.
    ...(done ? omitClips(job.result) : {}),
    // `joined`, when the caller is the POST that started or joined this scrape: it's the only thing
    // that lets a page tell "my scrape" from "someone else's".
    ...extra,
  };
}

function omitClips(result) {
  if (!result) return {};
  const { clips, ...rest } = result;
  return rest;
}

function finish(job, result) {
  job.state = "finished";
  job.result = result;
  // The finished list is the sorted one, so a page that comes back later gets it in the order the
  // queue is meant to read rather than the order the pages happened to arrive in.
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
}

function fail(job, message) {
  finish(job, { username: "", clips: [], note: "", error: message });
}

// Marks the job cancelled and stops the scrape.
//
// Cancellation is both eager and cooperative: the controller aborts whatever fetch is in flight
// right now (a page request, a guest sign-up, a backoff Medal asked us to wait out), and the
// `aborted` flag is what the walk between pages polls. The flag alone meant a cancel landed up to
// a whole page — and up to a thirty-second sign-up backoff — late, because the only place it was
// read was between requests.
function cancelJob(id) {
  const job = store.find(id);
  if (!job || job.state !== "running") return null;

  job.aborted = true;
  job.controller.abort();
  job.state = "cancelled";
  job.finishedAt = Date.now();
  log.info("profile fetch cancelled", { job: job.id, url: job.url, clips: job.collected.length });
  return job;
}

async function runScrape(job) {
  try {
    const result = await scrapeProfile(job.url, {
      // A real signal, so an in-flight request stops too — and `aborted` is still read between
      // pages, so a walk that's mid-loop gives up at its next page.
      signal: job.controller.signal,
      // The scrape reports only the clips a page added, so the job stays the one place that knows
      // the whole list and can answer a page that arrives (or comes back) halfway through.
      onProgress: (newClips) => {
        if (job.state !== "running") return;
        job.collected.push(...newClips);
      },
    });
    // A cancelled job has already been closed out; do not resurrect it.
    if (job.state === "running") finish(job, result);
  } catch (error) {
    if (job.state !== "running") return;
    // `cancelJob` closes the job out itself, so getting here means something else went wrong —
    // except for the narrow window where the abort lands after the state check above. Report that
    // as a cancellation rather than as a failure with an AbortError for a message.
    fail(job, job.controller.signal.aborted ? "Cancelled." : error?.message || "Profile fetch failed.");
  }
}

function createJob(url) {
  const job = store.createJob(randomUUID());
  job.url = normalizeUrl(url);
  job.state = "running";
  job.collected = [];
  job.result = null;
  job.aborted = false;
  job.controller = new AbortController();
  job.startedAt = Date.now();
  return store.add(job);
}

// Starts scraping `url` detached from any request, or joins the scrape already
// running for that profile. Returns { ok, job, joined }.
export function startProfileJob(url) {
  // Asked to stop: a scrape started now would be cancelled before it could report anything, so
  // refuse it the same way the capacity limit does.
  if (lifecycle.isShuttingDown()) {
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
export const shutdownJobs = lifecycle.shutdownJobs;

// Test hook: how many scrapes are still running. A case that ends while one is in flight would
// otherwise hand the next case a scrape it never asked for.
export function activeProfileJobCount() {
  return store.activeCount();
}

// Test hook: forget every job so cases do not leak into each other.
export function resetProfileJobs() {
  store.clear();
}
