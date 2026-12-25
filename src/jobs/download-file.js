// @ts-check
// Turning one clip into a file in the output folder.
//
// This is the half of a save that has nothing to do with jobs: pick a safe name, make the batch's
// folder, fetch the bytes to a temporary file, rename it into place, and give it the clip's own
// date. It's split out of ./download-jobs.js so that half can be read — and tested — without a job,
// a snapshot, or a page.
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

import fs from "node:fs";
import path from "node:path";
import { OUTPUT_DIR, TIMEZONE } from "../config.js";
import { isAllowedVideoUrl } from "../cdn/client.js";
import { writeClipToDisk } from "../cdn/stream.js";
import { realVideoUrl } from "../medal/clip-url.js";
import { clean } from "../../shared/filename.js";
import { MAX_NAME_BYTES, MAX_STEM_BYTES, MAX_FOLDER_SUFFIX_BYTES, truncateToBytes } from "../../shared/filename-limit.js";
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
  // The `?? ""` is parenthesised, not left in the chain: `??` binds looser than a method call, so
  // `.pop() ?? "".replace(…)` would put the rest of the chain on the *right* of the `??` and leave a
  // real name unsanitised. `pop()` on a non-empty array can't be undefined, but the type says it can.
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
  // The suffix is a tie-breaker for one second, not a way of routing around a broken OUTPUT_DIR, so
  // it's bounded. Without a ceiling, any `EEXIST` that isn't a claimed name — see the parent `mkdir`
  // below, which throws one when OUTPUT_DIR is a regular file — retries forever: the job never ends,
  // the batch stays "running", and shutdown waits out its whole deadline for it.
  for (let n = 0; n <= MAX_DIR_SUFFIX; n += 1) {
    const name = n === 0 ? stamp : `${stamp}_${n}`;
    const dir = path.join(OUTPUT_DIR, name);
    try {
      // The parent is made *outside* the retry below, because its `EEXIST` means something entirely
      // different from the child's. `recursive: true` reports `EEXIST` when a path component is a
      // regular file, so a `OUTPUT_DIR` that isn't a folder would look like "this name is taken",
      // and every suffix would fail the same way.
      await ensureOutputRoot();
      // Not `recursive: true` on the folder itself: that resolves happily when `dir` already exists,
      // which would let a second batch in the same second share the first one's folder and rename
      // straight over its files. Keeping this call strict about the last component is what makes
      // `EEXIST` here mean exactly one thing — a batch already claimed this second.
      await fs.promises.mkdir(dir);
      return dir;
    } catch (/** @type {any} */ error) {
      if (error.code === "EEXIST") continue;
      // Anything else (permissions, a file sitting where the folder should be) is a hard stop.
      // There is deliberately no fallback that saves into OUTPUT_DIR itself: the same permissions
      // that blocked the `mkdir` block the flat write too, so all it would do is trade a clear
      // failure for a silent one — `fs.rename` overwrites, so a batch landing there quietly replaces
      // the previous batch's identically-named clips.
      throw new Error(`Could not create the output folder: ${error?.message || error}`, { cause: error });
    }
  }
  throw new Error(`Could not create the output folder: ${MAX_DIR_SUFFIX} folders named "${stamp}_…" already exist in ${OUTPUT_DIR}`);
}

/**
 * Makes sure `OUTPUT_DIR` itself exists and is a folder, once per process.
 *
 * Once, because a batch that runs after this has passed can only be blocked by something that
 * appeared since — and re-`stat`ing a directory on every batch buys nothing against that. A missing
 * folder is still created (that's the plain `node server.js` case, where nobody made it first); a
 * path that exists but isn't a folder is refused here rather than surfacing as a retryable
 * `EEXIST` from inside the loop above.
 */
let outputRoot;
function ensureOutputRoot() {
  outputRoot ??= (async () => {
    try {
      await fs.promises.mkdir(OUTPUT_DIR, { recursive: true });
    } catch (/** @type {any} */ error) {
      if (error.code !== "EEXIST") throw error;
    }
    const stats = await fs.promises.stat(OUTPUT_DIR);
    if (!stats.isDirectory()) {
      throw Object.assign(new Error(`${OUTPUT_DIR} exists but is not a folder`), { code: "ENOTDIR" });
    }
  })().catch((error) => {
    // Don't cache a failure: a folder someone fixes while Badge runs should work without a restart.
    outputRoot = undefined;
    throw error;
  });
  return outputRoot;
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
 * The per-profile subfolders inside a batch's dated folder, keyed by clip index.
 *
 * A batch that spans several profiles — the usual result of ticking clips from more than one page —
 * gives each uploader their own folder under the dated one, so two people's clips aren't told apart
 * only by the uploader buried in each filename. A single-profile batch (or one where nothing carries
 * an uploader) keeps the flat layout: a lone folder for one profile is just a folder nobody asked to
 * open.
 *
 * The name is the uploader run through the same `clean` the filename's Uploader part uses, so the
 * folder reads like the file inside it; two uploaders that clean to the same name get `_1`, `_2` so
 * one never files over another's. A clip with no uploader in a multi-profile batch isn't attributable
 * to any profile, so it stays in the dated folder itself rather than in a folder of guesses.
 *
 * Bounded in bytes like a filename: a folder is a path component too, and a 100-character CJK
 * username is 300 bytes, which `mkdir` refuses with ENAMETOOLONG — taking down every clip that
 * uploader posted. The dedup suffix gets room of its own, so `_1` can't be the thing that tips it over.
 *
 * Returns an empty Map when the batch shouldn't be split, which is what lets the caller treat "no
 * subfolder" and "one flat folder" as the same case.
 */
/** @param {any[]} clips */
export function profileDirs(clips) {
  const uploaders = new Set();
  for (const clip of clips) {
    const uploader = String(clip.username ?? "").trim();
    if (uploader) uploaders.add(uploader);
  }
  // One profile (or none): nothing to split.
  if (uploaders.size <= 1) return new Map();

  const used = new Set();
  /** @type {Map<string, string>} */
  const nameFor = new Map();
  for (const uploader of uploaders) {
    // Room for the `_n` suffix below, so a name that only just fits can't be pushed over the limit by
    // the dedup that's meant to rescue it.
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
 * }} options
 * @returns {Promise<number>}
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
    } catch (/** @type {any} */ error) {
      if (signal?.aborted) throw error;
      // The retry wants a *different* url, which is why `recoverUrl` bypasses the cache: handing
      // back the one that just failed would re-run the same request and get the same answer.
      log?.info("clip retrying with a fresh url", { ...context, index, file: fileName, error: error.message });
      // `target` may itself have been recovered from an empty or off-host `clip.url`; comparing
      // against `clip.url` would miss that and retry the very same request.
      const freshUrl = await recoverUrl(clip, target);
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
/**
 * @param {string} tmpPath
 * @param {string} finalPath
 * @param {unknown} dateValue
 */
async function finishFile(tmpPath, finalPath, dateValue) {
  await fs.promises.rename(tmpPath, finalPath);
  const date = toValidDate(dateValue);
  // A clip with no usable date keeps the write time; that's a worse timestamp, not a failed save.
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
* @param {string} [triedUrl=clip.url] */
async function recoverUrl(clip, triedUrl = clip.url) {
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
  return freshUrl && freshUrl !== triedUrl && isAllowedVideoUrl(freshUrl) ? freshUrl : null;
}
