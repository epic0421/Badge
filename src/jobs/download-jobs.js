// @ts-check
// The download job store: a save runs on the server's own clock, not on the page's connection.
//
// A save tied to the HTTP request that started it dies with it — `response.on("close")` aborts the
// whole batch, so reloading the tab (or a phone locking its screen) kills every clip that's
// mid-write. So `POST /download` creates a job that keeps running whether or not anyone is watching,
// and a page finds out how it's going by asking: `GET /download?job=…` answers with one JSON object
// rather than a stream the page holds open:
//
//   { job, total, done, failed, cancelled, running, error, active: [ … ], clips: [ … ] }
//
// `active` is the clips being fetched right now, with their byte counts, which is what the page's
// caption is built from; `clips` is the batch's work list, so a page that never saw the save begin
// can draw the cards the progress bar is counting. Both are state, not history: a job holds counters
// and the clips in flight, never a log.
//
// See docs/how-it-works.md, "How a page learns what's happening", for why the page asks rather
// than being told.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { SAVE_CONCURRENCY_CLIPS, TIMEZONE } from "../config.js";
import { runPool } from "../utils/concurrency.js";
import { buildFilename } from "../../shared/filename.js";
import { resolveTimeZone } from "../../shared/timezone.js";
import { queueStore } from "../queue/store.js";
import { filenameSettings } from "../settings/filename-settings.js";
import { createJobStore } from "./job-store.js";
import { createJobLifecycle } from "./job-lifecycle.js";
import { batchOutputDir, saveClip, uniqueFileName, profileDirs } from "./download-file.js";
import { createLogger, redactUrl } from "../log.js";

const log = createLogger("batch");

const PROGRESS_INTERVAL_MS = 300; // cap how often one clip's byte count is recomputed

// One batch at a time. The page can't start a second (its button is a Cancel while a job runs), so
// this only bites a second tab or a scripted client — and two batches at once would just make both
// of them slow, since they share the one CDN socket pool anyway.
const MAX_ACTIVE_JOBS = 1;

/**
 * One clip's entry in a batch's work list, fixed when the batch is created. `savedAs`/`savedAt` and
 * `failedAt`/`failedMessage` are written as the clip finishes, and are what let a page that reloaded
 * mid-batch show which clips landed and which didn't.
 *
 * @typedef {object} SaveTask
 * @property {any} clip
 * @property {number} index
 * @property {string} subDir
 * @property {string} fileName
 * @property {string} [savedAs]
 * @property {string} [savedAt]
 * @property {string} [failedAt]
 * @property {string} [failedMessage]
 */

/**
 * A batch as this module holds it: the registry's base job (./job-store.js) plus everything a save
 * owns. Declared here rather than there because the payload is this job's business alone.
 *
 * @typedef {import("./job-store.js").Job & {
 *   status: "running" | "done" | "cancelled",
 *   timeZone: string,
 *   tasks: SaveTask[],
 *   total: number,
 *   done: number,
 *   failed: number,
 *   active: Map<number, object>,
 *   controller: AbortController,
 *   startedAt?: number,
 *   error?: string,
 * }} SaveJob
 */

/** @param {SaveJob} job */
const isRunning = (job) => job.status === "running";
const store = createJobStore({ isRunning });

// The shared shutdown gate: refuses new batches once the process is stopping, and waits for the
// running ones to let go of their files. See ./job-lifecycle.js for why that's one place.
const lifecycle = createJobLifecycle({
  store,
  isRunning,
  cancel: (job) => cancelJob(job),
  log,
  noun: "batches",
});

/**
 * A job: the clips to fetch, the counters a page reads from its snapshot, and the clips currently
 * in flight.
 *
 * `timeZone` is the requesting browser's IANA zone name (see `readTimeZone` in ../routes/download.js),
 * or null for "this server's own zone". It decides both the file names' date and time and the batch
 * folder's stamp, so a user in another zone from the container gets names and a folder in the time
 * they'd read on their own clock.
 */
/**
 * @param {any[]} clips
 * @param {string | null} timeZone
 * @returns {SaveJob}
 */
function createJob(clips, timeZone) {
  // Names are assigned serially up front so two clips sharing a title never race for the same
  // file, and each is a bare basename so a hostile clip field can't escape the output folder.
  const used = new Set();
  const job = store.createJob(crypto.randomBytes(12).toString("hex"));
  job.status = "running"; // "running" | "done" | "cancelled"
  // Resolved once, here, rather than per clip: an unusable name falls back to UTC and every clip in
  // the batch has to agree about which fallback it got.
  job.timeZone = resolveTimeZone(timeZone, TIMEZONE);
  // The template is read the moment the batch starts, not per clip: a batch that changed names
  // halfway through would file some clips under settings the user never pressed Download with.
  const settings = filenameSettings.get();
  // Computed once, over the batch's whole work list, so the split is decided up front and the
  // collision suffixes (`_1`, `_2`) are assigned serially, the same way the filenames are. Empty
  // when there's nothing to split.
  const subDirs = profileDirs(clips);
  job.tasks = clips.map((/** @type {any} */ clip, /** @type {number} */ index) => ({
    clip,
    index,
    subDir: subDirs.get(index) ?? "",
    fileName: uniqueFileName(buildFilename(clip, settings, job.timeZone), used),
  }));
  job.total = clips.length;
  job.done = 0;
  job.failed = 0;
  // index -> the last progress event of each clip being fetched right now.
  job.active = new Map();
  job.controller = new AbortController();
  return job;
}

/** The one job that's still fetching, if any. */
/** @returns {SaveJob | null} */
export function runningJob() {
  return store.running();
}

/** @param {string} id */
export function findJob(id) {
  return store.find(id);
}

/**
 * Registers a batch and starts it running detached. Returns `{ ok: false, job }` when a batch is
 * already in flight — `job` is that batch, which is the one the caller should show rather than
 * starting a second.
 *
 * The batch's first await is a `mkdir`, so nothing happens before the caller has had its chance to
 * answer the request that started the job: a caller that starts a job and replies in the same tick
 * can't be polled before the job exists.
 */
/**
 * @param {any[]} clips
 * @param {string | null} timeZone
 * @returns {{ ok: true, job: SaveJob } | { ok: false, job?: SaveJob | null, reason?: "stopping" }}
 */
export function startJob(clips, timeZone) {
  store.sweep();

  // A batch asked for during shutdown would never get to finish, so it's refused rather than
  // started and immediately cancelled.
  if (lifecycle.isShuttingDown()) return { ok: false, reason: "stopping" };
  if (store.activeCount() >= MAX_ACTIVE_JOBS) return { ok: false, job: store.running() };

  const job = store.add(createJob(clips, timeZone));
  log.info("batch started", { job: job.id, clips: job.total });
  // Deliberately not awaited: the batch outlives the request that started it. runBatch never
  // rejects, so there's nothing here that can become an unhandled rejection.
  // Kept on the job so `shutdownJobs` can wait for the clips in flight to release their files.
  job.settled = runBatch(job);
  return { ok: true, job };
}

/**
 * The whole state of a batch, as one JSON object: totals, what's in flight, and where the job
 * stands. This is the only way a page learns how a save is going, so everything the progress bar,
 * the caption and the batch's own cards are drawn from has to be here.
 *
 * `clips` is the batch's work list rather than a record of what happened, and it is fixed the moment
 * the batch is created — so a page that has already been handed it needs nothing more, and `seen`
 * (how many cards the caller says it holds, passed back as the `count` from its last answer) lets it
 * say so. While the batch runs only the cards past that point come back, so a long batch stops
 * re-serialising its full work list to every open tab on every poll; a page that reloads sends no
 * `seen` and is handed the whole list.
 *
 * Once the batch is over the whole list goes out regardless of `seen`: the final answer is where a
 * page reads which clips were saved (`savedAs`) and which failed, and it can only do that from the
 * complete set.
 */
/**
 * @param {SaveJob} job
 * @param {number} [seen]
 */
export function snapshotPayload(job, seen = 0) {
  const running = job.status === "running";
  // `seen` past the end just means "I have everything" — an empty tail.
  const from = running && Number.isInteger(seen) && seen > 0 ? Math.min(seen, job.tasks.length) : 0;
  return {
    job: job.id,
    total: job.total,
    done: job.done,
    failed: job.failed,
    cancelled: job.status === "cancelled",
    // Whether there's still work to do. A page that comes back to a batch that finished while it
    // was away reports the outcome rather than showing a progress bar that never moves.
    running,
    // Sending it every time keeps the answer self-describing for a page that joined part way through.
    count: job.tasks.length,
    // Only a batch that never got to fetch anything carries one, and it's the one thing the user
    // can act on — see `failBatch`.
    ...(job.error ? { error: job.error } : {}),
    active: [...job.active.values()],
    clips: job.tasks.slice(from).map(cardFor),
  };
}

/** Asks a running job to stop. Clips already on disk stay; the ones mid-write are discarded. */
/** @param {SaveJob} job */
export function cancelJob(job) {
  if (job.status !== "running") return false;
  log.info("batch cancel requested", { job: job.id, done: job.done, failed: job.failed, of: job.total });
  job.controller.abort();
  return true;
}

/**
 * Stops every batch for shutdown and resolves once they have let go of their files.
 *
 * Cancelling alone isn't enough: the wait on `job.settled` is what lets `runTask` delete a clip's
 * temp file instead of leaving a hidden `.badge-*.part` behind. See ./job-lifecycle.js.
 */
export const shutdownJobs = lifecycle.shutdownJobs;

/**
 * Drives a job to the end: a small pool of workers pulls clips off the queue, each writing one file
 * at a time. Never rejects — a clip that fails is counted and skipped, and an aborted job simply
 * stops pulling work — because nothing awaits it; it was deliberately left floating.
 */
/** @param {SaveJob} job */
async function runBatch(job) {
  const { signal } = job.controller;
  /** @type {string} */
  let dir;
  try {
    dir = await batchOutputDir(job.timeZone);
  } catch (/** @type {any} */ error) {
    failBatch(job, error?.message || String(error));
    return;
  }
  job.startedAt = Date.now();
  // The folder is the one thing about a save nobody can guess afterwards, so it's named here
  // rather than left to be inferred from the mount.
  log.info("batch output", { job: job.id, dir });

  let next = 0;
  async function worker() {
    while (!signal.aborted && next < job.tasks.length) {
      await runTask(job, job.tasks[next++], dir);
    }
  }

  try {
    await runPool(job.tasks.length, SAVE_CONCURRENCY_CLIPS, worker);
  } catch (error) {
    // runTask swallows everything it can, so this is our bug rather than a bad clip. Say so, but
    // still close the job out rather than leaving it stuck as "running" forever.
    log.error("batch ended early", { job: job.id, error });
  }

  await tidyBatchDir(job, dir);
  finish(job, signal.aborted ? "cancelled" : "done");
}

/**
 * Takes away the folders a batch left empty.
 *
 * The dated folder is made before the first clip is attempted, because making it is also how a batch
 * claims its name — so a batch whose clips all failed, or that was cancelled before the first write
 * landed, would otherwise leave a folder with nothing in it sitting in the downloads folder forever.
 * The per-uploader subfolders are made the same way, one per clip rather than one per folder, so a
 * clip that failed after its folder was made leaves the same thing one level down.
 *
 * `rmdir` is the whole safety: it refuses a folder that holds anything, so this can only ever remove
 * a folder the batch wrote nothing into. It can't touch a folder shared with an earlier batch (that
 * one's name was already taken, so this batch used `<stamp>_1`), and it can't touch a folder holding
 * a file. A folder that's already gone is the same answer as one that was empty, so both are ignored.
 *
 * Nothing waits on this: a folder that survives is untidy, not wrong, and the batch is over either
 * way.
 */
/**
 * @param {SaveJob} job
 * @param {string} dir
 */
async function tidyBatchDir(job, dir) {
  // Only the subfolders this batch was going to write into, and only the ones it actually made —
  // `runTask` makes a folder just before its clip, so a clip that never started made nothing.
  const subDirs = new Set(job.tasks.map((task) => task.subDir).filter(Boolean));
  for (const sub of subDirs) {
    await rmdirIfEmpty(path.join(dir, sub));
  }
  if (await rmdirIfEmpty(dir)) {
    log.info("batch output folder removed, nothing was saved", { job: job.id, dir });
  }
}

/** Removes `dir` if it's empty. Returns whether it went. */
/** @param {string} dir */
async function rmdirIfEmpty(dir) {
  try {
    await fs.promises.rmdir(dir);
    return true;
  } catch (/** @type {any} */ error) {
    // ENOTEMPTY: something is in there, which is the case that matters and the case `rmdir` covers.
    // ENOENT: someone else already took it. Anything else is a permission or an OS oddity, and worth
    // a line rather than a shrug — but still not worth failing a finished batch over.
    if (error?.code !== "ENOTEMPTY" && error?.code !== "ENOENT") log.debug("could not remove empty folder", { dir, error: error?.message });
    return false;
  }
}

/**
 * Saves one clip and records the outcome on the job and on the queue's card.
 *
 * The writing itself is ./download-file.js; everything here is the bookkeeping a page reads: the
 * counters, the in-flight entry the progress caption is built from, the `savedAs`/`failed` marks the
 * snapshot echoes, and the same facts stamped onto the stored card so a tab that wasn't here still
 * knows.
 */
/**
 * @param {SaveJob} job
 * @param {SaveTask} task
 * @param {string} dir
 */
async function runTask(job, task, dir) {
  const { clip, index, fileName } = task;
  const progress = makeProgressReporter(job, index, fileName);
  const { signal } = job.controller;

  // The folder is made here, just before the write, so a clip that never started never makes one —
  // and inside the `try`, so a folder that can't be made fails this clip rather than the whole batch.
  // A clip that fails *after* the folder is made does leave it, empty; `tidyBatchDir` clears those,
  // along with a dated folder the whole batch left empty.
  const clipDir = task.subDir ? path.join(dir, task.subDir) : dir;

  track(job, { index, name: clip.title, file: fileName, status: "start" });
  log.debug("clip started", { job: job.id, index, file: fileName });
  const startedAt = Date.now();
  try {
    if (task.subDir) await fs.promises.mkdir(clipDir, { recursive: true });
    const bytes = await saveClip(clip, { fileName, dir: clipDir, index, signal, onProgress: progress, log, context: { job: job.id } });

    job.done += 1;
    // The *name that was written*, not one re-derived from the page's template: a batch de-duplicates
    // collisions with `_2` suffixes, so only the writer knows the real name.
    task.savedAs = fileName;
    task.savedAt = new Date().toISOString();
    // The server moves the queued card itself, because a batch that finishes with every tab closed
    // has no page to do it. A clip the user removed from the queue mid-batch is simply not found,
    // which is the right answer: a card they threw away isn't this server's to put back.
    queueStore.markSaved(clip.link, task.savedAs, task.savedAt);
    // One line per saved clip. This is what makes `docker logs -f` show a save moving during a
    // long batch, which is otherwise invisible from outside a container.
    log.info("clip saved", { job: job.id, index, file: fileName, bytes, ms: Date.now() - startedAt });
    track(job, { index, name: clip.title, file: fileName, status: "done", bytes });
  } catch (/** @type {any} */ error) {
    // Aborting a job throws for every clip it had in flight; those aren't failures, they're clips
    // the user asked to stop, and counting them would report a cancelled batch as a broken one.
    if (!signal.aborted) {
      job.failed += 1;
      task.failedAt = new Date().toISOString();
      task.failedMessage = error.message;
      // A failed clip stays in the queue — "retry" is pressing Download again — so the mark is what
      // tells a reload, or a tab that wasn't here, that this clip has already been tried.
      queueStore.markFailed(clip.link, error.message, task.failedAt);
      log.warn("clip failed", {
        job: job.id,
        index,
        file: fileName,
        link: clip.link,
        url: redactUrl(clip.url),
        error: error.message,
      });
      track(job, { index, name: clip.title, file: fileName, status: "error", error: error.message });
    }
  }
}

// Longest title/thumbnail the snapshot will echo, per field. The body cap already bounds the whole
// request, but these keep one absurd field from being re-sent to the page on every single poll.
const MAX_TITLE_CHARS = 500;
const MAX_URL_CHARS = 2_000;
// A saved file's name. The writer built it from `uniqueFileName`, which is bounded by MAX_STEM_BYTES
// plus the `.mp4`, so this is a backstop: a path component can't exceed 255 bytes.
const MAX_FILENAME_CHARS = 300;
// One line of a failure, echoed to the page. The same cap the stored card uses, so a message that
// fits on a queue card also fits on the batch card it came from.
const MAX_FAILURE_CHARS = 200;

/**
 * The page-facing half of a stored clip: what a card is drawn from, plus the filename the clip is
 * being saved as.
 *
 * The fields are listed rather than spread from the stored clip on purpose: everything here goes back
 * out to the page on every poll, and shouldn't be echoed in unlimited quantity or under names the
 * page never asked for.
 */
/** @param {SaveTask} task */
function cardFor(task) {
  const clip = task.clip;
  return {
    index: task.index,
    file: task.fileName,
    title: text(clip.title, MAX_TITLE_CHARS),
    game: text(clip.game, 100),
    username: text(clip.username, 100),
    thumbnail: text(clip.thumbnail, MAX_URL_CHARS),
    link: text(clip.link, MAX_URL_CHARS),
    // The signed CDN link. It's the user's own clip and the user's own tabs that receive it, and
    // without it a page that joins mid-batch can't re-probe sizes for clips it never saw.
    url: text(clip.url, MAX_URL_CHARS),
    // Echoed as it came in: the page sends an ISO string and renders it through `new Date()`, so
    // narrowing this to a number would blank every date on a mirrored card.
    date: typeof clip.date === "string" || typeof clip.date === "number" ? clip.date : null,
    size: Number.isFinite(clip.size) && clip.size > 0 ? clip.size : 0,
    // Present only once this clip has actually been written, so a reload — or a second tab — can show
    // the clip as downloaded and leave it out of the next batch.
    ...(task.savedAs ? { savedAs: text(task.savedAs, MAX_FILENAME_CHARS), savedAt: task.savedAt } : {}),
    // And only once it has actually failed: the counts say how many clips failed, these say which and
    // why, which is the only way a page that reloaded mid-batch can tell.
    ...(task.failedAt
      ? { failed: true, failedAt: task.failedAt, failedMessage: text(task.failedMessage, MAX_FAILURE_CHARS) }
      : {}),
  };
}

/**
 * @param {unknown} value
 * @param {number} max
 */
function text(value, max) {
  if (typeof value !== "string") return "";
  return value.length > max ? value.slice(0, max) : value;
}

/**
 * Closes out a batch that never got to fetch anything, because its output folder couldn't be made.
 *
 * Every clip is counted as failed — none of them were saved — and the reason is carried on the
 * snapshot so the page can name it. Without that, a misconfigured `OUTPUT_DIR` looked like a batch
 * of clips that each failed for their own reasons.
 */
/**
 * @param {SaveJob} job
 * @param {string} message
 */
function failBatch(job, message) {
  job.failed = job.tasks.length;
  finish(job, "done", message);
}

/**
 * Closes the job out. Nothing is pushed anywhere: a page finds out by asking, and the snapshot
 * already carries the counts, the cancelled flag and any error, so the next poll is the report.
 *
 * `error` is only for a batch that never ran (see `failBatch`). The counts alone would read as "N
 * clips failed", which hides the one thing the user can act on — that the output folder is wrong.
 */
/**
 * @param {SaveJob} job
 * @param {"done" | "cancelled"} status
 * @param {string} [error]
 */
function finish(job, status, error) {
  if (job.status !== "running") return;
  job.status = status;
  job.finishedAt = Date.now();
  job.active.clear();
  if (error) job.error = error;

  // A batch that lost clips is worth a warning even though it completed: the browser shows the
  // counts, but nobody watching the container afterwards should have to guess.
  const level = error ? "error" : status === "cancelled" || job.failed ? "warn" : "info";
  log.at(level, error ? "batch could not start" : "batch finished", {
    job: job.id,
    ok: job.done,
    failed: job.failed,
    cancelled: status === "cancelled",
    error,
    ms: job.startedAt ? Date.now() - job.startedAt : undefined,
  });
}

/**
 * Records what one clip is doing, so the next snapshot can name it.
 *
 * The job keeps the in-flight set because the progress caption is built from it — "Downloading 4/23 —
 * My clip.mp4" needs the clip's name and byte count, not just the totals.
 */
/**
 * @param {SaveJob} job
 * @param {{ index: number, status: string, [key: string]: any }} event
 */
function track(job, event) {
  if (job.status !== "running") return;
  // A clip that has started is in flight whether or not it has reported bytes yet, so both events
  // claim the slot: a page polling in the first moments of a clip still gets it named.
  if (event.status === "start" || event.status === "progress") job.active.set(event.index, event);
  else if (event.status === "done" || event.status === "error") job.active.delete(event.index);
}

/**
 * Builds a throttled progress callback that streams at most one `progress` line per clip per
 * interval — the byte counts only ever leave the job inside a snapshot, so recomputing them faster
 * than a page can ask for them is work nobody uses.
 */
/**
 * @param {SaveJob} job
 * @param {number} index
 * @param {string} fileName
 */
function makeProgressReporter(job, index, fileName) {
  let last = 0;
  return (/** @type {number} */ bytes, /** @type {number | null} */ total) => {
    const now = Date.now();
    if (now - last < PROGRESS_INTERVAL_MS) return;
    last = now;
    track(job, { index, file: fileName, status: "progress", bytes, total: Number.isFinite(total) ? total : null });
  };
}
