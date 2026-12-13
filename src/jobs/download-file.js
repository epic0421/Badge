// Turning one clip into a file in the output folder.
//
// This is the half of a save that has nothing to do with jobs: pick a safe name, make the batch's
// folder, fetch the bytes to a temporary file, rename it into place, and give it the clip's own
// date. It's split out of ./download-jobs.js so that half can be read — and tested — without a job,
// a snapshot, or a page. What stays in the job module is the bookkeeping: the counters, the in-flight
// set a progress caption is built from, and the marks written onto the queue's card.
//
// Two rules run through this file and are worth stating once:
//
//   Nothing is ever written to its final name. Every clip lands in a `.part` file that is renamed
//   into place only after the last byte, so a cancelled or failed clip can't leave a truncated
//   video that looks like a saved one — and `fs.rename` overwrites, so a half-written file must
//   never share a name with a finished one.
//
//   Names and folders are built from untrusted text. A clip's title comes off Medal's API, so every
//   path this file returns is a single component with separators and control characters stripped,
//   bounded in *bytes* rather than characters.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { OUTPUT_DIR, TIMEZONE } from "../config.js";
import { isAllowedVideoUrl } from "../cdn/client.js";
import { writeClipToDisk } from "../cdn/stream.js";
import { realVideoUrl } from "../medal/clip-url.js";
import { clean } from "../../shared/filename.js";
import { MAX_STEM_BYTES, truncateToBytes } from "../../shared/filename-limit.js";
import { clipIdFrom } from "../../shared/medal-links.js";
import { zonedParts, resolveTimeZone } from "../../shared/timezone.js";

/**
 * Turns a built stem into a unique, safe `<base>.mp4` filename within the output folder. Only the
 * final path component is used and all path separators and control characters are stripped, so the
 * result can never be a path that leaves the folder. `used` tracks names already handed out in this
 * batch so duplicates get a numeric suffix instead of overwriting each other.
 *
 * The base is bounded in *bytes*, not characters: a path component may be at most 255 bytes of UTF-8
 * on Linux and macOS, and 120 CJK characters is 360 bytes. Trimming by character count let the final
 * rename fail with ENAMETOOLONG — after the clip had already been downloaded in full.
 * `buildFilename` already trims to the same number, so this is the backstop that keeps the promise
 * whatever the stem's provenance turns out to be.
 */
export function uniqueFileName(name, used) {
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
 * The folder one batch writes into: `OUTPUT_DIR` plus a subfolder stamped with the moment the batch
 * was fetched, in the same shape as the default filename's date and time (`2026-12-07_02.55.13`).
 * The stamp is the fetch time — the moment Download all was pressed — not the clips' recorded dates,
 * so everything one batch saves shares one folder regardless of when the clips were made.
 *
 * Only one batch runs at a time, but a fresh batch can start the same second a previous one ended,
 * so a name already on disk gets `_1`, `_2`, … rather than having two batches share a folder. The
 * first `mkdir` is the batch's first await, which is what lets a caller that starts a job and
 * polls in the same tick not miss the fact that it started.
 *
 * Rejects when the folder can't be made, which the caller turns into a failed batch.
 */
export async function batchOutputDir(timeZone) {
  const stamp = fetchStamp(new Date(), timeZone);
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
      // There is deliberately no fallback that saves into OUTPUT_DIR itself: it could never rescue
      // anything, since the same permissions that blocked the `mkdir` block the flat write too, so
      // all it would do is trade a clear failure for a silent one — `fs.rename` overwrites, so a
      // batch landing there quietly replaces the previous batch's identically-named clips.
      // The OS message already names the path, so it isn't repeated here.
      throw new Error(`Could not create the output folder: ${error?.message || error}`, { cause: error });
    }
  }
}

/**
 * `2026-12-07_02.55.13` — date and time, filename-safe, matching the default filename parts.
 *
 * `timeZone` is an IANA zone name — the requesting browser's, or this server's own when the caller
 * didn't send one (see `readTimeZone` in ../routes/download.js). The fields are read through
 * `Intl` in that zone, so the stamp is that zone's wall clock whatever `process.env.TZ` happens to
 * be.
 *
 * It used to take a UTC offset in minutes and shift the instant, then read the shifted instant's
 * **UTC** fields — a two-step that cancelled out only when the server ran in UTC, and that was wrong
 * for half the year in any zone with daylight saving, because one offset is a fact about one moment
 * rather than about a place.
 */
function fetchStamp(date, timeZone) {
  const p = zonedParts(date, resolveTimeZone(timeZone, TIMEZONE));
  return `${p.year}-${p.month}-${p.day}_${p.hour}.${p.minute}.${p.second}`;
}

/**
 * The per-profile subfolders inside a batch's dated folder, keyed by clip index.
 *
 * A batch that spans several profiles — the usual result of ticking clips from more than one page —
 * used to drop every file into one dated folder, where the only thing telling two people's clips
 * apart was the uploader buried in each filename. So when a batch carries more than one uploader,
 * each uploader's clips get their own folder under the dated one. A single-profile batch (or one
 * where nothing carries an uploader) keeps the flat layout: a lone folder for one profile is just a
 * folder nobody asked to open.
 *
 * The name is the uploader run through the same `clean` the filename's Uploader part uses, so the
 * folder reads like the file inside it; two uploaders that clean to the same name get `_1`, `_2` so
 * one never files over another's. A clip with no uploader in a multi-profile batch isn't attributable
 * to any profile, so it stays in the dated folder itself rather than in a folder of guesses.
 *
 * Returns an empty Map when the batch shouldn't be split, which is what lets the caller treat "no
 * subfolder" and "one flat folder" as the same case.
 */
export function profileDirs(clips) {
  const uploaders = new Set();
  for (const clip of clips) {
    const uploader = String(clip.username ?? "").trim();
    if (uploader) uploaders.add(uploader);
  }
  // One profile (or none): nothing to split.
  if (uploaders.size <= 1) return new Map();

  const used = new Set();
  const nameFor = new Map();
  for (const uploader of uploaders) {
    const base = clean(uploader) || "unknown";
    let name = base;
    for (let n = 1; used.has(name.toLowerCase()); n += 1) name = `${base}_${n}`;
    used.add(name.toLowerCase());
    nameFor.set(uploader, name);
  }

  const dirs = new Map();
  for (const [index, clip] of clips.entries()) {
    const uploader = String(clip.username ?? "").trim();
    if (uploader) dirs.set(index, nameFor.get(uploader));
  }
  return dirs;
}

/**
 * Fetches one clip and puts it at `dir/fileName`, resolving to the number of bytes written.
 *
 * Throws when the clip couldn't be saved; the temporary file is always removed first, so a failure
 * leaves nothing behind for the next batch to trip over. The caller does not have to clean up.
 *
 * A clip with no url is the normal state of one Medal disguises, not an error: the lookup happens
 * here, so one clip the page hadn't resolved yet costs that clip and not the batch.
 *
 * A stale signed url is the usual reason a fetch fails, and the retry succeeding is the normal
 * outcome — so the second attempt is logged at info, not warn.
 *
 * `onProgress(bytes, total)` is called as the bytes land, and `log` is the caller's logger so the
 * retry line carries the job it belongs to. `index` names the temporary file — so a stray `.part`
 * left behind by a killed process can be traced to the clip it came from — and `context` is whatever
 * fields the caller wants on the lines this writes.
 */
export async function saveClip(clip, { fileName, dir, index, signal, onProgress, log, context = {} }) {
  const finalPath = path.join(dir, fileName);
  const tmpPath = path.join(dir, `.badge-${process.pid}-${index}-${Math.random().toString(36).slice(2)}.part`);
  // A size the page already has is only ever a hint for the downloader's resume logic; a clip whose
  // size was never probed arrives as 0 or undefined, and neither is a claim about the file.
  const claimedSize = Number.isFinite(clip.size) && clip.size > 0 ? clip.size : null;

  try {
    const target = isAllowedVideoUrl(clip.url) ? clip.url : await recoverUrl(clip);
    if (!target) throw new Error("Couldn't find a video link for this clip.");

    // Only the *transfer* is retried. Putting the rename inside this `try` would read a filesystem
    // failure — a name too long, a folder removed mid-batch — as a dead CDN url, and spend a fresh
    // clip page and a whole second download to fail the same rename again.
    let bytes;
    try {
      bytes = await writeClipToDisk(target, claimedSize, signal, tmpPath, onProgress);
    } catch (error) {
      if (signal?.aborted) throw error;
      // The retry wants a *different* url, which is why `recoverUrl` bypasses the cache: handing
      // back the one that just failed would re-run the same request and get the same answer.
      log?.info("clip retrying with a fresh url", { ...context, index, file: fileName, error: error.message });
      const freshUrl = await recoverUrl(clip);
      if (!freshUrl) throw error;
      bytes = await writeClipToDisk(freshUrl, claimedSize, signal, tmpPath, onProgress);
    }
    await finishFile(tmpPath, finalPath, clip.date);
    return bytes;
  } catch (error) {
    await fs.promises.rm(tmpPath, { force: true }).catch(() => {});
    throw error;
  }
}

/**
 * Moves the finished download into place and gives it the clip's own date, so the file on disk
 * carries the moment the clip was recorded rather than the moment it was downloaded.
 */
async function finishFile(tmpPath, finalPath, dateValue) {
  await fs.promises.rename(tmpPath, finalPath);
  const date = toValidDate(dateValue);
  // A clip with no usable date keeps the write time; that's a worse timestamp, not a failed save.
  if (date) await fs.promises.utimes(finalPath, date, date).catch(() => {});
}

function toValidDate(value) {
  if (value == null) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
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
