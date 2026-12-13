// The download job store: a save runs on the server's own clock, not on the page's connection.
//
// A save tied to the HTTP request that started it dies with it — `response.on("close")` aborts the
// whole batch, so reloading the tab (or a phone locking its screen) kills every clip that's
// mid-write. So `POST /download` creates a job that keeps running whether or not anyone is watching,
// and a page finds out how it's going by asking. A viewer can detach (reload, navigate away) and come
// back to `GET /download?job=…`, which answers with where the job has got to.
//
// That answer is one JSON object rather than a stream the page holds open:
//
//   { job, total, done, failed, cancelled, running, error, active: [ … ], clips: [ … ] }
//
// `active` is the clips being fetched right now, with their byte counts, which is what the page's
// caption is built from; `clips` is the batch's work list, so a page that never saw the save begin
// can draw the cards the progress bar is counting. Both are state, not history: a job holds a
// handful of counters and the clips in flight, never a log, and a page that arrives halfway through
// is drawn from the same answer as one that was there from the start.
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
import { collectionStore } from "../collection/store.js";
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
 * in flight. Nothing here is tied to a request — a job nobody ever asks about still runs to
 * completion, which is the entire point.
 *
 * `timeZone` is the requesting browser's IANA zone name (see `readTimeZone` in ../routes/download.js),
 * or null for "this server's own zone". It decides both the file names' date and time and the batch
 * folder's stamp, so a user in another zone from the container gets names and a folder in the time
 * they'd read on their own clock.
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
  // A batch that spans more than one profile files each uploader's clips into their own folder under
  // the dated one. Computed once, here, so the split is decided by the batch's whole work list rather
  // than clip by clip — and so the collision suffixes (`_1`, `_2`) are assigned serially, the same way
  // the filenames are. Empty when there's nothing to split.
  const subDirs = profileDirs(clips);
  job.tasks = clips.map((clip, index) => ({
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
export function runningJob() {
  return store.running();
}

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
export function startJob(clips, timeZone) {
  store.sweep();

  // A batch asked for during shutdown would never get to finish, so it's refused rather than
  // started and immediately cancelled — the caller gets a refusal it can explain rather than a
  // batch that dies mid-clip.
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
 * `clips` is the batch's work list rather than a record of what happened. Unlike a profile scrape,
 * that list is fixed the moment the batch is created and never grows — so a page that has already
 * been handed it needs nothing more from it, and `seen` lets it say so.
 *
 * `seen` is how many cards the caller says it already holds (it passes back the `count` from its
 * last answer). While the batch runs, only the cards past that point come back — which, for a page
 * that attached and got the whole list, is none of them, so a long batch stops re-serialising its
 * full work list to every open tab on every poll. A page that reloads sends no `seen` and is handed
 * the whole list, exactly what one that lost its grid needs.
 *
 * Once the batch is over the whole list goes out regardless of `seen`: the final answer is where a
 * page reads which clips were saved (`savedAs`) and which failed, and it can only do that from the
 * complete set.
 */
export function snapshotPayload(job, seen = 0) {
  const running = job.status === "running";
  // Only a running batch is trimmed; a finished one always sends the whole list so the saved and
  // failed cards are all present. `seen` past the end just means "I have everything" — an empty tail.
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
    // How many cards the batch has in total, so a page can pass it back as `seen` and be sent only
    // what it's missing. It never changes mid-batch (the list is fixed), but sending it every time
    // keeps the answer self-describing for a page that joined part way through.
    count: job.tasks.length,
    // Only a batch that never got to fetch anything carries one, and it's the one thing the user
    // can act on — see `failBatch`.
    ...(job.error ? { error: job.error } : {}),
    active: [...job.active.values()],
    clips: job.tasks.slice(from).map(cardFor),
  };
}

/** Asks a running job to stop. Clips already on disk stay; the ones mid-write are discarded. */
export function cancelJob(job) {
  if (job.status !== "running") return false;
  log.info("batch cancel requested", { job: job.id, done: job.done, failed: job.failed, of: job.total });
  job.controller.abort();
  return true;
}

/**
 * Stops every batch for shutdown and resolves once they have let go of their files.
 *
 * A batch runs on the server's clock, not the request's, so closing the HTTP server says nothing
 * about it: without this, `docker stop` kills a save that nobody is watching, and — worse — kills
 * it *between* writing a clip's last byte and renaming its temp file into place, which leaves a
 * hidden `.badge-*.part` in the output folder and a clip nobody was told about. Hence the wait on
 * `job.settled` rather than just the cancel: `runTask` deletes the temp file in its `catch`.
 */
export const shutdownJobs = lifecycle.shutdownJobs;

/**
 * Drives a job to the end: a small pool of workers pulls clips off the queue, each writing one file
 * at a time. Never rejects — a clip that fails is counted and skipped, and an aborted job simply
 * stops pulling work — because nothing awaits it; it was deliberately left floating.
 */
async function runBatch(job) {
  const { signal } = job.controller;
  let dir;
  try {
    dir = await batchOutputDir(job.timeZone);
  } catch (error) {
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

  finish(job, signal.aborted ? "cancelled" : "done");
}

/**
 * Saves one clip and records the outcome on the job and on the queue's card.
 *
 * The writing itself is ./download-file.js; everything here is the bookkeeping a page reads: the
 * counters, the in-flight entry the progress caption is built from, the `savedAs`/`failed` marks the
 * snapshot echoes, and the same facts stamped onto the stored card so a tab that wasn't here still
 * knows.
 */
async function runTask(job, task, dir) {
  const { clip, index, fileName } = task;
  const progress = makeProgressReporter(job, index, fileName);
  const { signal } = job.controller;

  // A multi-profile batch files this clip under its uploader's folder; a flat batch (or a clip with
  // no uploader in a split one) writes straight into the dated folder. The folder is made here, just
  // before the write, so a batch that never reaches a clip never leaves an empty folder behind — and
  // inside the `try`, so a folder that can't be made fails this clip rather than the whole batch.
  const clipDir = task.subDir ? path.join(dir, task.subDir) : dir;

  track(job, { index, name: clip.title, file: fileName, status: "start" });
  log.debug("clip started", { job: job.id, index, file: fileName });
  const startedAt = Date.now();
  try {
    if (task.subDir) await fs.promises.mkdir(clipDir, { recursive: true });
    const bytes = await saveClip(clip, { fileName, dir: clipDir, index, signal, onProgress: progress, log, context: { job: job.id } });

    job.done += 1;
    // Recorded on the task so the snapshot can echo it, which is how a page learns this clip is
    // already on disk. It's the *name that was written*, not one re-derived from the page's template:
    // a batch de-duplicates collisions with `_2` suffixes, so only the writer knows the real name.
    task.savedAs = fileName;
    task.savedAt = new Date().toISOString();
    // The same fact, acted on in the queue as the file lands. A page moves its own card when it's
    // there to see the batch end, but a batch that finishes with every tab closed has no page to do
    // it — so the server moves it itself, and a queue re-read later already shows the clip in the
    // done list rather than still waiting. A clip the user removed from the queue mid-batch is simply
    // not found, which is the right answer: a card they threw away isn't this server's to put back.
    collectionStore.markSaved(clip.link, task.savedAs, task.savedAt);
    // One line per saved clip. This is what makes `docker logs -f` show a save moving during a
    // long batch, which is otherwise invisible from outside a container.
    log.info("clip saved", { job: job.id, index, file: fileName, bytes, ms: Date.now() - startedAt });
    track(job, { index, name: clip.title, file: fileName, status: "done", bytes });
  } catch (error) {
    // Aborting a job throws for every clip it had in flight; those aren't failures, they're clips
    // the user asked to stop, and counting them would report a cancelled batch as a broken one.
    if (!signal.aborted) {
      job.failed += 1;
      task.failedAt = new Date().toISOString();
      task.failedMessage = error.message;
      // The same fact, on the queued card as it happens. A failed clip stays in the queue — "retry"
      // is pressing Download again — so the mark is what tells a reload, or a tab that wasn't here,
      // that this clip has already been tried and what went wrong.
      collectionStore.markFailed(clip.link, error.message, task.failedAt);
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
// plus the `.mp4`, so this is a backstop rather than a real limit — a path component can't exceed 255
// bytes, and 300 characters is comfortably more than that in any encoding.
const MAX_FILENAME_CHARS = 300;
// One line of a failure, echoed to the page. The same cap the stored card uses, so a message that
// fits on a queue card also fits on the batch card it came from.
const MAX_FAILURE_CHARS = 200;

/**
 * The page-facing half of a stored clip: what a card is drawn from, plus the filename the clip is
 * being saved as.
 *
 * The fields are listed rather than spread from the stored clip on purpose. Everything here goes
 * back out to the page on every poll, and a page renders clip text with `textContent` and clip urls
 * through `thumbnailUrl`/`medalPageUrl` — so a hostile value can't execute, but it still shouldn't
 * be echoed in unlimited quantity or under names the page never asked for.
 */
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
    // Present only once this clip has actually been written. A page keeps these on its card so a
    // reload — or a second tab — can show the clip as downloaded and leave it out of the next batch.
    ...(task.savedAs ? { savedAs: text(task.savedAs, MAX_FILENAME_CHARS), savedAt: task.savedAt } : {}),
    // And only once it has actually failed. A page that reloaded mid-batch, or a second tab that
    // joined one, has no other way to tell which of the clips still on screen have already been
    // tried: the counts say how many failed, and these say which, and why.
    ...(task.failedAt
      ? { failed: true, failedAt: task.failedAt, failedMessage: text(task.failedMessage, MAX_FAILURE_CHARS) }
      : {}),
  };
}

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
 * My clip.mp4" needs the clip's name and byte count, not just the totals. Nothing is pushed to
 * anybody: whoever polls gets the set in their snapshot.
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
function makeProgressReporter(job, index, fileName) {
  let last = 0;
  return (bytes, total) => {
    const now = Date.now();
    if (now - last < PROGRESS_INTERVAL_MS) return;
    last = now;
    track(job, { index, file: fileName, status: "progress", bytes, total: Number.isFinite(total) ? total : null });
  };
}
