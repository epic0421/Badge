// The download job store: a save runs on the server's own clock, not on the page's connection.
//
// A save used to live and die with the HTTP request that started it — `response.on("close")`
// aborted the whole batch, so reloading the tab (or a phone locking its screen) killed every clip
// that was mid-write. This moves that work off the request: `POST /download` creates a job that
// keeps running whether or not anyone is watching, and the page is only a viewer of it. A viewer
// can detach (reload, navigate away) and come back to `GET /download?job=…`, which hands it a
// snapshot of where the job got to and then the live events from that point on.
//
// The stream is newline-delimited JSON, one object per line:
//
//   {"status":"snapshot","job":"…","total":23,"done":5,"failed":1,"cancelled":false,"running":true,"active":[…],"clips":[…]}
//   {"index":0,"name":"My clip","file":"My clip.mp4","status":"start"}
//   {"index":0,"file":"My clip.mp4","status":"progress","bytes":1048576,"total":43637588}
//   {"index":0,"file":"My clip.mp4","status":"done","bytes":43637588}
//   {"index":1,"file":"Other.mp4","status":"error","error":"CDN responded 403"}
//   {"status":"batch","job":"…","ok":21,"failed":1,"cancelled":false}              (last line)
//
// A snapshot is sent *instead of* replaying the events a viewer missed, which keeps a job's memory
// flat: it holds a handful of counters and the clips in flight, never a log. The counts in the
// snapshot are the viewer's starting point, so anything it sees afterwards is new. The `clips` the
// snapshot carries are the batch's work list rather than a record of what happened, so that promise
// still holds — see `snapshot` below for why the page needs them.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { OUTPUT_DIR, SAVE_CONCURRENCY_CLIPS } from "../config.js";
import { isAllowedVideoUrl } from "../cdn/client.js";
import { writeClipToDisk } from "../cdn/stream.js";
import { runPool } from "../utils/concurrency.js";
import { realVideoUrl } from "../medal/clip-url.js";
import { MAX_STEM_BYTES, truncateToBytes } from "../../shared/filename-limit.js";
import { clipIdFrom } from "../../shared/medal-links.js";
import { createJobStore } from "./job-store.js";
import { createStatusChannel } from "./status.js";
import { createLogger, redactUrl } from "../log.js";

const log = createLogger("batch");

const PROGRESS_INTERVAL_MS = 300; // cap how often per-clip byte progress is streamed

// One batch at a time. The page can't start a second (its button is a Cancel while a job runs), so
// this only bites a second tab or a scripted client — and two batches at once would just make both
// of them slow, since they share the one CDN socket pool anyway.
const MAX_ACTIVE_JOBS = 1;

// The doorbell every open page listens on, so a save started in one tab is picked up by the others
// without any of them polling. `startJob` rings it when a batch opens and `finish()` when one
// closes — only this module knows which of its exits are terminal, so both rings live here rather
// than in the shared store.
export const statusChannel = createStatusChannel({ hasRunning: () => store.activeCount() > 0 });

const store = createJobStore({ isRunning: (job) => job.status === "running" });

/**
 * Set once the process has been asked to stop. It refuses new batches (see `startJob`) and is what
 * makes `shutdownJobs` idempotent, so a second SIGTERM doesn't restart the wait.
 */
let shuttingDown = false;

/**
 * A job: the clips to fetch, the counters every viewer is told about, and the responses currently
 * watching it. Nothing here is tied to a request — a job with no viewers at all still runs to
 * completion, which is the entire point.
 */
function createJob(clips, tzOffset) {
  // Names are assigned serially up front so two clips sharing a title never race for the same
  // file, and each is a bare basename so a hostile `name` can't escape the output folder.
  const used = new Set();
  const job = store.createJob(crypto.randomBytes(12).toString("hex"));
  job.status = "running"; // "running" | "done" | "cancelled"
  // Minutes behind UTC the requesting browser reported, so the batch folder is stamped in the
  // user's wall-clock time even when this server runs in a different zone than they do.
  job.tzOffset = Number.isFinite(tzOffset) ? clampTzOffset(tzOffset) : null;
  job.tasks = clips.map((clip, index) => ({ clip, index, fileName: uniqueFileName(clip.name, used) }));
  job.total = clips.length;
  job.done = 0;
  job.failed = 0;
  // index -> the last progress event of each clip being fetched right now.
  job.active = new Map();
  job.controller = new AbortController();
  job.summary = null;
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
 * The batch's first await is a `mkdir`, so nothing is emitted before the caller has had its chance
 * to attach a viewer: a caller that starts a job and attaches in the same tick sees every event.
 */
export function startJob(clips, tzOffset) {
  store.sweep();

  // A batch asked for during shutdown would never get to finish, so it's refused rather than
  // started and immediately cancelled — the caller gets a refusal it can explain rather than a
  // batch that dies mid-clip.
  if (shuttingDown) return { ok: false, reason: "stopping" };
  if (store.activeCount() >= MAX_ACTIVE_JOBS) return { ok: false, job: store.running() };

  const job = store.add(createJob(clips, tzOffset));
  log.info("batch started", { job: job.id, clips: job.total });
  // Rings before the batch's first await, so a page already listening hears about it in the same
  // tick the POST is answered. The bell carries no id — see ../jobs/status.js.
  statusChannel.notify();
  // Deliberately not awaited: the batch outlives the request that started it. runBatch never
  // rejects, so there's nothing here that can become an unhandled rejection.
  // Kept on the job so `shutdownJobs` can wait for the clips in flight to release their files.
  job.settled = runBatch(job);
  return { ok: true, job };
}

const VIEWERS = { snapshot, terminal: (job) => job.summary };

/**
 * Hands `response` the job's current state and, while the job runs, every event after it.
 *
 * The snapshot and the listener registration happen in the same tick, which is what makes the deal
 * honest: no event can slip out between the counts the viewer was given and the events it's sent
 * afterwards. A finished job sends its snapshot and summary and closes immediately, so every viewer
 * — first one or late one — ends on the same `batch` line.
 */
export function attach(job, response) {
  store.attach(job, response, VIEWERS);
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
 * about it: without this, `docker stop` kills a save that has no viewer attached, and — worse —
 * kills it *between* writing a clip's last byte and renaming its temp file into place, which
 * leaves a hidden `.badge-*.part` in the output folder and a clip nobody was told about.
 *
 * Cancelling is not enough on its own either. `runTask` deletes the temp file in its `catch`, so
 * the abort has to be followed by the batch's own promise before the process may exit.
 */
export async function shutdownJobs() {
  if (shuttingDown) return;
  shuttingDown = true;

  const running = [...store.all()].filter((job) => job.status === "running");
  if (!running.length) return;

  log.info("stopping batches for shutdown", { jobs: running.length });
  for (const job of running) cancelJob(job);
  // runBatch swallows everything, so this never rejects; the catch is only here so a future change
  // that lets it throw can't strand the shutdown in an unhandled rejection.
  await Promise.all(running.map((job) => job.settled.catch(() => {})));
}

/**
 * Drives a job to the end: a small pool of workers pulls clips off the queue, each writing one file
 * at a time. Never rejects — a clip that fails is counted and skipped, and an aborted job simply
 * stops pulling work — because nobody is awaiting it once the first viewer has gone.
 */
async function runBatch(job) {
  const { signal } = job.controller;
  let dir;
  try {
    dir = await batchOutputDir(job.tzOffset);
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
    // still close out the job and its viewers instead of leaving them hanging.
    log.error("batch ended early", { job: job.id, error });
  }

  finish(job, signal.aborted ? "cancelled" : "done");
}

/**
 * The folder one batch writes into: `OUTPUT_DIR` plus a subfolder stamped with the moment the batch
 * was fetched, in the same shape as the default filename's date and time (`2026-12-07_02.55.13`).
 * The stamp is the fetch time — the moment Download all was pressed — not the clips' recorded dates,
 * so everything one batch saves shares one folder regardless of when the clips were made.
 *
 * Only one batch runs at a time, but a fresh batch can start the same second a previous one ended,
 * so a name already on disk gets `_1`, `_2`, … rather than having two batches share a folder. The
 * first `mkdir` is the batch's first await, which is what lets a caller that starts a job and
 * attaches in the same tick see every event.
 *
 * Rejects when the folder can't be made, which `runBatch` turns into a failed batch.
 */
async function batchOutputDir(tzOffset) {
  const stamp = fetchStamp(new Date(), tzOffset);
  for (let n = 0; ; n += 1) {
    const name = n === 0 ? stamp : `${stamp}_${n}`;
    const dir = path.join(OUTPUT_DIR, name);
    try {
      // Not `recursive: true`: that resolves happily when `dir` already exists, which would let a
      // second batch in the same second share the first one's folder and rename straight over its
      // files. Creating the parent separately keeps this call strict about the last component.
      await fs.promises.mkdir(path.dirname(dir), { recursive: true });
      await fs.promises.mkdir(dir);
      return dir;
    } catch (error) {
      if (error.code === "EEXIST") continue; // a batch already claimed this second
      // Anything else (permissions, a file sitting where the folder should be) is a hard stop.
      // There used to be a fallback that saved into OUTPUT_DIR itself, but it could never rescue
      // anything: the same permissions that blocked the `mkdir` block the flat write too, so all
      // it did was trade a clear failure for a silent one — `fs.rename` overwrites, so a batch
      // landing here quietly replaced the previous batch's identically-named clips.
      // The OS message already names the path, so it isn't repeated here.
      throw new Error(`Could not create the output folder: ${error?.message || error}`, { cause: error });
    }
  }
}

/**
 * `2026-12-07_02.55.13` — date and time, filename-safe, matching the default filename parts.
 *
 * `tzOffset` is the requesting browser's UTC offset in minutes (its `getTimezoneOffset()`, so
 * positive for zones behind UTC). When present, the instant is shifted into that zone and the parts
 * read as **UTC** — the shift has already moved the instant onto the user's wall clock, so reading
 * local fields would apply the server's own zone a second time. That double-shift is easy to miss
 * because it cancels out when the server runs in UTC; it surfaces the moment `process.env.TZ` is
 * something else (config.js sets it from the `TZ` setting), which is exactly the Docker default.
 *
 * Without an offset there's nothing to shift, so the server's own local time is used.
 */
function fetchStamp(date, tzOffset) {
  const p = (n) => String(n).padStart(2, "0");
  if (Number.isFinite(tzOffset)) {
    const shifted = new Date(date.getTime() - tzOffset * 60_000);
    return `${shifted.getUTCFullYear()}-${p(shifted.getUTCMonth() + 1)}-${p(shifted.getUTCDate())}_${p(shifted.getUTCHours())}.${p(shifted.getUTCMinutes())}.${p(shifted.getUTCSeconds())}`;
  }
  return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())}_${p(date.getHours())}.${p(date.getMinutes())}.${p(date.getSeconds())}`;
}

/** Keeps a client-supplied UTC offset sane: whole minutes within the real range of zones. */
function clampTzOffset(offset) {
  const minutes = Math.round(offset);
  return Math.max(-14 * 60, Math.min(14 * 60, minutes));
}

/**
 * Downloads one clip to a temporary file, then atomically renames it to its final name and stamps
 * the original clip date as its modified time. A stale page URL is retried once against the
 * authoritative clip endpoint. Failures are reported to any viewer and the partial file removed.
 */
async function runTask(job, task, dir) {
  const { clip, index, fileName } = task;
  const finalPath = path.join(dir, fileName);
  const tmpPath = path.join(dir, `.badge-${process.pid}-${index}-${Math.random().toString(36).slice(2)}.part`);
  const claimedSize = Number.isFinite(clip.size) && clip.size > 0 ? clip.size : null;
  const progress = makeProgressReporter(job, index, fileName);
  const { signal } = job.controller;

  emit(job, { index, name: clip.name, file: fileName, status: "start" });
  log.debug("clip started", { job: job.id, index, file: fileName });
  const startedAt = Date.now();
  try {
    // A clip with no url is the normal state of one Medal disguises, not an error: the page
    // stays selectable and the lookup happens here, so one clip we hadn't resolved yet costs
    // that clip and not the batch.
    const target = isAllowedVideoUrl(clip.url) ? clip.url : await recoverUrl(clip);
    if (!target) throw new Error("Couldn't find a video link for this clip.");

    let bytes;
    try {
      bytes = await writeClipToDisk(target, claimedSize, signal, tmpPath, progress);
    } catch (error) {
      if (signal.aborted) throw error;
      // A stale signed url is the usual reason, and the retry succeeding is the normal outcome —
      // so this is info rather than a warning, but it's the line that explains a slow clip.
      log.info("clip retrying with a fresh url", { job: job.id, index, file: fileName, error: error.message });
      const freshUrl = await recoverUrl(clip);
      if (!freshUrl) throw error;
      bytes = await writeClipToDisk(freshUrl, claimedSize, signal, tmpPath, progress);
    }

    await fs.promises.rename(tmpPath, finalPath);
    await applyClipDate(finalPath, clip.date);
    job.done += 1;
    // One line per saved clip. This is what makes `docker logs -f` show a save moving during a
    // long batch, which is otherwise invisible from outside a container.
    log.info("clip saved", { job: job.id, index, file: fileName, bytes, ms: Date.now() - startedAt });
    emit(job, { index, name: clip.name, file: fileName, status: "done", bytes });
  } catch (error) {
    await fs.promises.rm(tmpPath, { force: true }).catch(() => {});
    // Aborting a job throws for every clip it had in flight; those aren't failures, they're clips
    // the user asked to stop, and counting them would report a cancelled batch as a broken one.
    if (!signal.aborted) {
      job.failed += 1;
      log.warn("clip failed", {
        job: job.id,
        index,
        file: fileName,
        link: clip.link,
        url: redactUrl(clip.url),
        error: error.message,
      });
      emit(job, { index, name: clip.name, file: fileName, status: "error", error: error.message });
    }
  }
}

/**
 * The state a viewer needs to carry on from: totals, what's in flight, and where the job stands.
 *
 * `clips` is the batch's own card list, so a page that never saw the save begin can draw the cards
 * the progress bar is counting. It costs nothing to keep: these are the records the job already
 * holds to do the work, and the header's promise that a job stores "no log" still holds — a log
 * would be every event, whereas this is the work list, which is fixed at the moment the batch is
 * created and never grows.
 */
function snapshot(job) {
  return {
    status: "snapshot",
    job: job.id,
    total: job.total,
    done: job.done,
    failed: job.failed,
    cancelled: job.status === "cancelled",
    // Whether there's still work to do. A viewer that comes back to a batch that finished while it
    // was away reports the outcome rather than showing a progress bar that never moves.
    running: job.status === "running",
    active: [...job.active.values()],
    clips: job.tasks.map(cardFor),
  };
}

// Longest title/thumbnail the snapshot will echo, per field. The body cap already bounds the whole
// request, but these keep one absurd field from being re-sent to every viewer on every attach.
const MAX_TITLE_CHARS = 500;
const MAX_URL_CHARS = 2_000;

/**
 * The viewer-facing half of a stored clip: what a card is drawn from, plus the filename the clip is
 * being saved as.
 *
 * The fields are listed rather than spread from the stored clip on purpose. Everything here goes
 * back out to every page watching the batch, and a page renders clip text with `textContent` and
 * clip urls through `thumbnailUrl`/`medalPageUrl` — so a hostile value can't execute, but it still
 * shouldn't be echoed in unlimited quantity or under names the page never asked for.
 */
function cardFor(task) {
  const clip = task.clip;
  return {
    index: task.index,
    file: task.fileName,
    title: text(clip.title, MAX_TITLE_CHARS),
    // The page's own filename stem, so a restored card can preview the name it was saved under.
    name: text(clip.name, MAX_TITLE_CHARS),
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
 * summary line so the page can name it. Without that, a misconfigured `OUTPUT_DIR` looked like a
 * batch of clips that each failed for their own reasons.
 */
function failBatch(job, message) {
  job.failed = job.tasks.length;
  finish(job, "done", message);
}

/**
 * Closes the job out: no more events, one summary line, and every viewer's stream ends.
 *
 * `error` is only for a batch that never ran (see `failBatch`). The counts alone would read as "N
 * clips failed", which hides the one thing the user can act on — that the output folder is wrong.
 */
function finish(job, status, error) {
  if (job.status !== "running") return;
  job.status = status;
  job.finishedAt = Date.now();
  job.active.clear();
  job.summary = {
    status: "batch",
    job: job.id,
    ok: job.done,
    failed: job.failed,
    cancelled: status === "cancelled",
    ...(error ? { error } : {}),
  };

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

  store.broadcast(job, job.summary);
  store.endViewers(job);
  // The other half of the doorbell. A page that was showing this batch can now come out of its
  // "saving" state, and one that was waiting can start the save the user had already given up on.
  statusChannel.notify();
}

/** Fans one event out to every viewer. A job that's over emits nothing. */
function emit(job, event) {
  if (job.status !== "running") return;
  // A clip that has started is in flight whether or not it has reported bytes yet, so both events
  // claim the slot: a viewer attaching in the first moments of a clip still gets it named.
  if (event.status === "start" || event.status === "progress") job.active.set(event.index, event);
  else if (event.status === "done" || event.status === "error") job.active.delete(event.index);

  store.broadcast(job, event);
}

/**
 * Turns a clip title into a unique, safe `<base>.mp4` filename within the output folder. Only the
 * final path component of the title is used and all path separators and control characters are
 * stripped, so the result can never be a path that leaves the folder. `used` tracks names already
 * handed out in this batch so duplicates get a numeric suffix instead of overwriting each other.
 *
 * The base is bounded in *bytes*, not characters: a path component may be at most 255 bytes of UTF-8
 * on Linux and macOS, and 120 CJK characters is 360 bytes. Trimming by character count let the final
 * rename fail with ENAMETOOLONG — after the clip had already been downloaded in full. The browser
 * trims to the same number before it asks, so this is the backstop for a scripted client that skips
 * the page.
 */
function uniqueFileName(name, used) {
  let base = String(name ?? "")
    .replace(/\\/g, "/")
    .split("/")
    .pop()
    .replace(/[\\/:*?"<>|\x00-\x1f]/g, "")
    .replace(/^\.+/, "")
    .trim()
    .replace(/\.mp4$/i, "");
  base = truncateToBytes(base, MAX_STEM_BYTES);
  if (!base) base = "clip";

  let candidate = `${base}.mp4`;
  for (let n = 1; used.has(candidate.toLowerCase()); n += 1) {
    candidate = `${base}_${n}.mp4`;
  }
  used.add(candidate.toLowerCase());
  return candidate;
}

/**
 * Sets a saved file's modified (and access) time to the clip's original date, so the file on disk
 * carries the moment the clip was recorded rather than the moment it was downloaded. Silently does
 * nothing if the clip has no usable date.
 */
async function applyClipDate(filePath, dateValue) {
  const date = toValidDate(dateValue);
  if (!date) return;
  await fs.promises.utimes(filePath, date, date).catch(() => {});
}

function toValidDate(value) {
  if (value == null) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

/**
 * Builds a throttled progress callback that streams at most one `progress` line per clip per
 * interval, so a fast download doesn't flood every viewer with byte counts.
 */
function makeProgressReporter(job, index, fileName) {
  let last = 0;
  return (bytes, total) => {
    const now = Date.now();
    if (now - last < PROGRESS_INTERVAL_MS) return;
    last = now;
    emit(job, { index, file: fileName, status: "progress", bytes, total: Number.isFinite(total) ? total : null });
  };
}

/**
 * When a download fails, asks Medal for the clip's authoritative URL and returns it if it differs
 * from the one we tried and is still an allowed host. Returns null if the clip id is unknown, the
 * lookup itself fails, or the URL is unchanged — in which case the original error stands.
 */
async function recoverUrl(clip) {
  const clipId = clip.link ? clipIdFrom(clip.link) : "";
  if (!clipId) return null;
  let freshUrl;
  try {
    // useCache: false — the url we just failed on is still inside its signature window, so a
    // cached answer would be that same dead url handed straight back.
    freshUrl = await realVideoUrl(clipId, { useCache: false });
  } catch {
    return null;
  }
  return freshUrl && freshUrl !== clip.url && isAllowedVideoUrl(freshUrl) ? freshUrl : null;
}
