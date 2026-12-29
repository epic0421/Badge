// @ts-check

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { SAVE_CONCURRENCY_CLIPS, TIMEZONE } from "../config.js";
import { runPool } from "../utils/concurrency.js";
import { buildFilename } from "../../shared/filename.js";
import { isValidSize } from "../../shared/queue-limit.js";
import { resolveTimeZone } from "../../shared/timezone.js";
import { queueStore } from "../queue/store.js";
import { filenameSettings } from "../settings/filename-settings.js";
import { createJobStore } from "./job-store.js";
import { createJobLifecycle } from "./job-lifecycle.js";
import { batchOutputDir, saveClip, uniqueFileName, profileDirs } from "./download-file.js";
import { createLogger, redactUrl } from "../log.js";

const log = createLogger("batch");

const PROGRESS_INTERVAL_MS = 300;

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
 *   discard?: boolean,
 * }} SaveJob
 */

/** @param {SaveJob} job */
const isRunning = (job) => job.status === "running";
const store = createJobStore({ isRunning });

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
  const used = new Set();
  const job = store.createJob(crypto.randomBytes(12).toString("hex"));
  job.status = "running";
  job.timeZone = resolveTimeZone(timeZone, TIMEZONE);
  const settings = filenameSettings.get();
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

  if (lifecycle.isShuttingDown()) return { ok: false, reason: "stopping" };
  if (store.activeCount() >= MAX_ACTIVE_JOBS) return { ok: false, job: store.running() };

  const job = store.add(createJob(clips, timeZone));
  log.info("Download batch started", { job: job.id, clips: job.total });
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
  const from = running && Number.isInteger(seen) && seen > 0 ? Math.min(seen, job.tasks.length) : 0;
  return {
    job: job.id,
    total: job.total,
    done: job.done,
    failed: job.failed,
    cancelled: job.status === "cancelled",
    running,
    count: job.tasks.length,
    ...(job.error ? { error: job.error } : {}),
    active: [...job.active.values()],
    clips: job.tasks.slice(from).map(cardFor),
  };
}

/** Asks a running job to stop. Clips already on disk stay; the ones mid-write are discarded. */
/** @param {SaveJob} job @param {{ discard?: boolean }} [options] */
export function cancelJob(job, { discard = false } = {}) {
  if (job.status !== "running") return false;
  if (discard) job.discard = true;
  log.info("Download cancellation requested", { job: job.id, done: job.done, failed: job.failed, of: job.total, discard });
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
  log.info("Download output directory ready", { job: job.id, dir });

  let next = 0;
  async function worker() {
    while (!signal.aborted && next < job.tasks.length) {
      await runTask(job, job.tasks[next++], dir);
    }
  }

  try {
    await runPool(job.tasks.length, SAVE_CONCURRENCY_CLIPS, worker);
  } catch (error) {
    log.error("Download batch ended early", { job: job.id, error });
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
  const subDirs = new Set(job.tasks.map((task) => task.subDir).filter(Boolean));
  for (const sub of subDirs) {
    await rmdirIfEmpty(path.join(dir, sub));
  }
  if (await rmdirIfEmpty(dir)) {
    log.info("Empty download folder removed", { job: job.id, dir });
  }
}

/** Removes `dir` if it's empty. Returns whether it went. */
/** @param {string} dir */
async function rmdirIfEmpty(dir) {
  try {
    await fs.promises.rmdir(dir);
    return true;
  } catch (/** @type {any} */ error) {
    if (error?.code !== "ENOTEMPTY" && error?.code !== "ENOENT") log.debug("Could not remove empty folder", { dir, error: error?.message });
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

  const clipDir = task.subDir ? path.join(dir, task.subDir) : dir;

  track(job, { index, name: clip.title, file: fileName, status: "start" });
  log.debug("Clip download started", { job: job.id, index, file: fileName });
  const startedAt = Date.now();
  try {
    if (task.subDir) await fs.promises.mkdir(clipDir, { recursive: true });
    const bytes = await saveClip(clip, { fileName, dir: clipDir, index, signal, onProgress: progress, log, context: { job: job.id }, discard: job.discard });
    if (signal.aborted && job.discard) {
      await fs.promises.rm(path.join(clipDir, fileName), { force: true }).catch(() => {});
      return;
    }

    job.done += 1;
    task.savedAs = fileName;
    task.savedAt = new Date().toISOString();
    queueStore.markSaved(clip.link, task.savedAs, task.savedAt, clip);
    log.info("Clip saved", { job: job.id, index, file: fileName, bytes, ms: Date.now() - startedAt });
    track(job, { index, name: clip.title, file: fileName, status: "done", bytes });
  } catch (/** @type {any} */ error) {
    if (error?.code === "QUEUE_FULL") {
      await fs.promises.rm(path.join(clipDir, fileName), { force: true }).catch(() => {});
    }
    if (!signal.aborted) {
      job.failed += 1;
      task.failedAt = new Date().toISOString();
      task.failedMessage = error.message;
      queueStore.markFailed(clip.link, error.message, task.failedAt, clip);
      log.warn("Clip download failed", {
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

const MAX_TITLE_CHARS = 500;
const MAX_URL_CHARS = 2_000;
const MAX_FILENAME_CHARS = 300;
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
    url: text(clip.url, MAX_URL_CHARS),
    date: typeof clip.date === "string" || typeof clip.date === "number" ? clip.date : null,
    size: isValidSize(clip.size) && clip.size > 0 ? clip.size : 0,
    ...(task.savedAs ? { savedAs: text(task.savedAs, MAX_FILENAME_CHARS), savedAt: task.savedAt } : {}),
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
 * Unless cancellation was already requested, every clip is counted as failed — none of them were
 * saved — and the reason is carried on the snapshot so the page can name it. A cancellation that
 * wins the race keeps the cancelled state and leaves the clips retryable instead.
 */
/**
 * @param {SaveJob} job
 * @param {string} message
 */
function failBatch(job, message) {
  const at = new Date().toISOString();
  if (!job.controller.signal.aborted) {
    job.failed = job.tasks.length;
    for (const task of job.tasks) {
      task.failedAt = at;
      task.failedMessage = message;
      queueStore.markFailed(task.clip.link, message, at, task.clip);
    }
  }
  // Cancellation wins over a later folder-creation failure. Keep the reason, but do not turn
  // cancelled work into a batch of failed clips or overwrite the accepted cancellation state.
  finish(job, job.controller.signal.aborted ? "cancelled" : "done", message);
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

  const level = error ? "error" : status === "cancelled" || job.failed ? "warn" : "info";
  log.at(level, error ? "Download batch could not start" : "Download batch finished", {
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
