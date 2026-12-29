// @ts-check

import fs from "node:fs";
import path from "node:path";
import { OUTPUT_DIR, TIMEZONE } from "../config.js";
import { isDiskFailure, writeClipToDisk } from "../cdn/stream.js";
import { realVideoUrl, isUsableVideoUrl } from "../medal/clip-url.js";
import { clean } from "../../shared/filename.js";
import { MAX_NAME_BYTES, MAX_STEM_BYTES, MAX_FOLDER_SUFFIX_BYTES, truncateToBytes } from "../../shared/filename-limit.js";
import { isValidSize } from "../../shared/queue-limit.js";
import { clipIdFrom } from "../../shared/medal-links.js";
import { zonedParts, resolveTimeZone } from "../../shared/timezone.js";

/**
 * Turns a built stem into a unique, safe `<base>.mp4` filename within the output folder. Only the
 * final path component is used and all path separators and control characters are stripped, so the
 * result can never be a path that leaves the folder. `used` tracks names already handed out in this
 * batch so duplicates get a numeric suffix instead of overwriting each other.
 *
 * The base is bounded in *bytes*, not characters: a path component may be at most 255 bytes of UTF-8
 * on Linux and macOS, and 120 CJK characters is 360 bytes — a character-count trim fails the final
 * rename with ENAMETOOLONG, after the clip has been downloaded in full. `buildFilename` already trims
 * to the same number, so this is the backstop that keeps the promise whatever the stem's provenance.
 */
/**
 * @param {unknown} name
 * @param {Set<string>} used
 */
export function uniqueFileName(name, used) {
  let base = (String(name ?? "").replace(/\\/g, "/").split("/").pop() ?? "")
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

/** How many `_n` suffixes one fetch stamp may need before the batch is refused rather than retried. */
const MAX_DIR_SUFFIX = 100;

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
/** @param {string | null} timeZone */
export async function batchOutputDir(timeZone) {
  const stamp = fetchStamp(new Date(), timeZone);
  for (let n = 0; n <= MAX_DIR_SUFFIX; n += 1) {
    const name = n === 0 ? stamp : `${stamp}_${n}`;
    const dir = path.join(OUTPUT_DIR, name);
    try {
      await ensureOutputRoot();
      await fs.promises.mkdir(dir);
      return dir;
    } catch (/** @type {any} */ error) {
      if (error.code === "EEXIST") continue;
      throw new Error(`Could not create the output folder: ${error?.message || error}`, { cause: error });
    }
  }
  throw new Error(`Could not create the output folder: ${MAX_DIR_SUFFIX} folders named "${stamp}_…" already exist in ${OUTPUT_DIR}`);
}

/**
 * Makes sure `OUTPUT_DIR` itself exists and is a folder before each batch.
 *
 * The check cannot be memoized: an operator or another process can remove the root after an earlier
 * batch. Recreate a missing root, and refuse a path that exists but is not a directory.
 */
async function ensureOutputRoot() {
  try {
    await fs.promises.mkdir(OUTPUT_DIR, { recursive: true });
  } catch (/** @type {any} */ error) {
    if (error.code !== "EEXIST") throw error;
  }
  const stats = await fs.promises.stat(OUTPUT_DIR);
  if (!stats.isDirectory()) {
    throw Object.assign(new Error(`${OUTPUT_DIR} exists but is not a folder`), { code: "ENOTDIR" });
  }
}

/**
 * `2026-12-07_02.55.13` — date and time, filename-safe, matching the default filename parts.
 *
 * `timeZone` is an IANA zone name — the requesting browser's, or this server's own when the caller
 * didn't send one (see `readTimeZone` in ../routes/download.js). The fields are read through
 * `Intl` in that zone, so the stamp is that zone's wall clock whatever `process.env.TZ` happens to
 * be.
 */
/**
 * @param {Date} date
 * @param {string | null} timeZone
 */
function fetchStamp(date, timeZone) {
  const p = zonedParts(date, resolveTimeZone(timeZone, TIMEZONE));
  return `${p.year}-${p.month}-${p.day}_${p.hour}.${p.minute}.${p.second}`;
}

/**
 * Returns per-uploader subfolders for multi-profile batches, keyed by clip index. Single-profile
 * batches stay flat. Names use the filename cleaner, with collision suffixes and byte limits that
 * leave room for those suffixes; clips without an uploader stay in the dated folder.
 */
/** @param {any[]} clips */
export function profileDirs(clips) {
  const uploaders = new Set();
  for (const clip of clips) {
    const uploader = String(clip.username ?? "").trim();
    if (uploader) uploaders.add(uploader);
  }
  if (uploaders.size <= 1) return new Map();

  const used = new Set();
  /** @type {Map<string, string>} */
  const nameFor = new Map();
  for (const uploader of uploaders) {
    const base = truncateToBytes(clean(uploader) || "unknown", MAX_NAME_BYTES - MAX_FOLDER_SUFFIX_BYTES) || "unknown";
    let name = base;
    for (let n = 1; used.has(name.toLowerCase()); n += 1) name = `${base}_${n}`;
    used.add(name.toLowerCase());
    nameFor.set(uploader, name);
  }

  /** @type {Map<number, string>} */
  const dirs = new Map();
  for (const [index, clip] of clips.entries()) {
    const uploader = String(clip.username ?? "").trim();
    const name = uploader ? nameFor.get(uploader) : undefined;
    if (name) dirs.set(index, name);
  }
  return dirs;
}

/**
 * Fetches one clip to `dir/fileName` and returns the bytes written. Temporary files are removed on
 * failure. Missing URLs are resolved here, and stale-URL retries are logged at info. `onProgress`
 * reports bytes; `index` makes temporary files traceable and `context` adds job fields to logs.
 */
/**
 * @param {any} clip
 * @param {{
 *   fileName: string,
 *   dir: string,
 *   index: number,
 *   signal?: AbortSignal,
 *   onProgress?: (bytes: number, total: number | null) => void,
 *   log?: { info: (message: string, fields?: Record<string, unknown>) => void },
 *   context?: Record<string, unknown>,
 *   discard?: boolean,
 * }} options
 * @returns {Promise<number>}
 */
export async function saveClip(clip, { fileName, dir, index, signal, onProgress, log, context = {}, discard = false }) {
  const finalPath = path.join(dir, fileName);
  const tmpPath = path.join(dir, `.badge-${process.pid}-${index}-${Math.random().toString(36).slice(2)}.part`);
  const claimedSize = isValidSize(clip.size) && clip.size > 0 ? clip.size : null;

  try {
    const target = isUsableVideoUrl(clip.url) ? clip.url : await recoverUrl(clip, clip.url, signal);
    if (!target) throw new Error("Couldn't find a video link for this clip.");

    let bytes;
    try {
      bytes = await writeClipToDisk(target, claimedSize, signal, tmpPath, onProgress);
    } catch (/** @type {any} */ error) {
      if (signal?.aborted || isDiskFailure(error)) throw error;
      log?.info("clip retrying with a fresh url", { ...context, index, file: fileName, error: error.message });
      const freshUrl = await recoverUrl(clip, error?.finalUrl || target, signal);
      if (!freshUrl) throw error;
      bytes = await writeClipToDisk(freshUrl, claimedSize, signal, tmpPath, onProgress);
    }
    await finishFile(tmpPath, finalPath, clip.date, signal, discard);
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
/**
 * @param {string} tmpPath
 * @param {string} finalPath
 * @param {unknown} dateValue
 * @param {AbortSignal | undefined} [signal]
 * @param {boolean} [discard]
 */
async function finishFile(tmpPath, finalPath, dateValue, signal, discard = false) {
  // A cancel before the rename must not leave an in-flight temporary file behind. If a queue clear
  // wins during or just after the rename, remove the new file rather than leaving it unrecorded.
  if (signal?.aborted) throw new Error("aborted");
  await fs.promises.rename(tmpPath, finalPath);
  if (signal?.aborted && discard) {
    await fs.promises.rm(finalPath, { force: true }).catch(() => {});
    throw new Error("aborted");
  }
  const date = toValidDate(dateValue);
  if (date) await fs.promises.utimes(finalPath, date, date).catch(() => {});
}

/** @param {unknown} value */
function toValidDate(value) {
  if (value == null) return null;
  const date = value instanceof Date ? value : new Date(/** @type {string | number} */ (value));
  return Number.isNaN(date.getTime()) ? null : date;
}

/**
 * When a download fails, asks Medal for the clip's authoritative URL and returns it if it differs
 * from the one we tried and is still an allowed host. Returns null if the clip id is unknown, the
 * lookup itself fails, or the URL is unchanged — in which case the original error stands.
 */
/** @param {any} clip
* @param {string} [triedUrl=clip.url]
* @param {AbortSignal} [signal] */
async function recoverUrl(clip, triedUrl = clip.url, signal) {
  const clipId = clip.link ? clipIdFrom(clip.link) : "";
  if (!clipId || signal?.aborted) return null;
  let freshUrl;
  try {
    freshUrl = await realVideoUrl(clipId, { useCache: false, signal });
  } catch {
    return null;
  }
  if (signal?.aborted) return null;
  return freshUrl && freshUrl !== triedUrl && isUsableVideoUrl(freshUrl) ? freshUrl : null;
}
