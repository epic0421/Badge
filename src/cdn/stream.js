// @ts-check
// Fetching one CDN video and writing it to disk, as fast as Medal allows.
//
// Medal's CDN throttles every connection to about 2.5 MB/s, but lets us reach roughly
// 6.25 MB/s in total — so a big clip goes more than twice as fast when it's fetched in
// several byte ranges at once. The pieces are launched ahead of the writer and stitched back
// together in order, so a save of any size streams through a fixed memory budget rather than
// needing the clip in RAM.
//
// Which url we may fetch, how redirects are policed and how the sockets are budgeted all
// live in ./client.js; this file is only about assembling the bytes.

import fs from "node:fs";
import { pipeline } from "node:stream/promises";
import { LOOKAHEAD_PARTS, MAX_BUFFERED_BYTES } from "../config.js";
import { fetchVideo, fetchRange, withCdnSlot, checkContentRange, RangeMismatchError } from "./client.js";
import { drainBody } from "../utils/response.js";
import { createLogger, redactUrl } from "../log.js";

const log = createLogger("cdn");

/** Below this a clip isn't worth splitting; the extra requests cost more than they save. */
export const MULTIPART_MIN_BYTES = 8 << 20;
const MIN_CHUNK_BYTES = 2 << 20;
const MAX_CHUNK_BYTES = 8 << 20;
/** Aim for this many pieces. */
const TARGET_PARTS = 16;
// LOOKAHEAD_PARTS (pieces fetched ahead of the writer) and MAX_BUFFERED_BYTES are env-tunable
// and live in ../config.js.

/**
 * Ask the CDN how big the file is and whether it will honour Range requests.
 * Returns 0 when it won't (or we can't tell), which means "just stream it".
 *
 * `signal` is optional: a probe that's queued behind a full socket pool is exactly as cancellable
 * as the fetch it precedes, and a cancelled save shouldn't spend a slot on one more probe.
 *
 * The one-byte piece is checked the same way a real piece is. A probe that read the total out of a
 * malformed or shifted `content-range` would plan the whole download from a number the CDN never
 * properly stated, and every piece afterwards would be validated against a lie.
 */
/**
 * @param {string} target
 * @param {AbortSignal | null | undefined} signal
 * @returns {Promise<number>}
 */
export async function probeTotal(target, signal) {
  return withCdnSlot(async () => {
    const upstream = await fetchVideo(target, "bytes=0-0", signal);
    try {
      if (upstream.status !== 206) return 0;
      const total = checkContentRange(upstream.headers.get("content-range"), { start: 0, end: 0 });
      // A zero-length file can't be served as a one-byte piece, so a probe claiming one is a CDN
      // that isn't describing its own file. Answering 0 sends the clip down the single-stream
      // path, which is the only path that can still save it.
      return total > 0 ? total : 0;
    } catch (error) {
      // A CDN that answers the probe's range wrongly is a CDN we can't plan pieces against.
      // "0" means "this file won't split", which is exactly the right conclusion here — and it's
      // one the single-stream path can still act on, rather than a failed clip.
      if (error instanceof RangeMismatchError) return 0;
      throw error;
    } finally {
      await drainBody(upstream);
    }
  }, signal);
}

/**
 * Yield the file's bytes in order while keeping several ranged requests in flight.
 *
 * Pieces are launched as soon as they can be — not as soon as the browser has swallowed the
 * previous one — otherwise the pipeline starves: writing an 8 MB piece to a slow reader takes
 * seconds, and every CDN socket sits idle meanwhile. Memory is bounded instead by
 * MAX_BUFFERED_BYTES, so a browser that reads slowly slows the CDN down rather than making us
 * hold the whole clip.
 */
/**
 * @param {string} target
 * @param {number} total
 * @param {AbortSignal | null | undefined} signal
 * @returns {AsyncGenerator<Uint8Array>}
 */
async function* rangeParts(target, total, signal) {
  const partSize = Math.min(MAX_CHUNK_BYTES, Math.max(MIN_CHUNK_BYTES, Math.ceil(total / TARGET_PARTS)));
  const partCount = Math.ceil(total / partSize);
  /** index -> { bytes } or { error } */
  /** @type {Map<number, { bytes?: Uint8Array | null, error?: unknown }>} */
  const settled = new Map();
  /** @type {(() => void) | null} */
  let wake = null;
  let next = 0;
  let inFlight = 0;
  let buffered = 0;
  /** The first error, which is the one worth reporting — everything after it is its knock-on. */
  let failure = null;

  // The pieces get a cancel button of their own, wired to the caller's and to this generator's own
  // death. Without it, a piece that fails leaves its siblings running: the caller only learns the
  // generator threw once this function has returned, and by then the other pieces are still holding
  // CDN sockets — which is the whole budget the next clip is waiting for. Since any missing piece
  // means the file can't be assembled in order, a failure is the end of the clip, so the rest are
  // asked to stop at once.
  const parts = new AbortController();
  const abort = () => parts.abort(signal?.reason);
  signal?.addEventListener("abort", abort, { once: true });

  const notify = () => {
    const resolve = wake;
    wake = null;
    if (resolve) resolve();
  };

  /** @param {unknown} error */
  const fail = (error) => {
    failure ??= error;
    abort();
    notify();
  };

  const maybeLaunch = () => {
    while (next < partCount && inFlight < LOOKAHEAD_PARTS && buffered < MAX_BUFFERED_BYTES) {
      const index = next++;
      const start = index * partSize;
      const last = Math.min(total - 1, start + partSize - 1);
      inFlight++;
      fetchRange(target, start, last, parts.signal, { total }).then(
        (bytes) => {
          inFlight--;
          buffered += bytes?.length || 0;
          settled.set(index, { bytes });
          notify();
        },
        (error) => {
          inFlight--;
          settled.set(index, { error });
          fail(error);
        },
      );
    }
  };

  try {
    maybeLaunch();

    for (let index = 0; index < partCount; index++) {
      for (;;) {
        // Any piece's failure ends the clip, so it ends the wait too — which is what reports the
        // first error rather than the "aborted" the cancellation hands the piece we were blocked on.
        if (failure) throw failure;
        if (settled.has(index)) break;
        await new Promise((/** @type {(value: void) => void} */ resolve) => {
          wake = resolve;
        });
      }

      // The loop above only breaks once this index has settled, so it's here.
      const result = /** @type {{ bytes?: Uint8Array | null, error?: unknown }} */ (settled.get(index));
      settled.delete(index);
      if (result.error) throw result.error;
      if (!result.bytes) {
        // The CDN stopped honouring Range part way through the file. That's not a reason to fail
        // the clip — one plain request needs no range support — so it's reported as the kind of
        // error the caller falls back on.
        throw new RangeMismatchError(`the CDN stopped honouring Range at piece ${index}`);
      }
      buffered -= result.bytes.length;
      maybeLaunch();
      yield result.bytes;
    }
  } finally {
    // Covers the caller walking away mid-file (a cancelled save, or a disk that refused the write)
    // as well as the failure path above: either way, nothing else should still be fetching.
    abort();
    signal?.removeEventListener("abort", abort);
  }
}

/** A piece that stops delivering bytes for this long is abandoned (mirrors client.js). */
const CHUNK_IDLE_TIMEOUT_MS = 30_000;

/**
 * Yields a response body chunk by chunk, giving up if it stalls or `signal` aborts. The
 * per-chunk idle timer resets on every chunk, so a slow-but-alive file is never killed while
 * one that has actually stopped fails fast instead of hanging the caller.
 */
/**
 * @param {Response} response
 * @param {AbortSignal | null | undefined} signal
 * @returns {AsyncGenerator<Uint8Array>}
 */
async function* bodyChunks(response, signal) {
  if (!response.body) return;
  const reader = response.body.getReader();

  // Detached on the way out (see fetchRange): one signal covers every part of a batch, and a
  // listener left behind per response is a listener kept for the life of the job.
  let onAbort;
  const aborted = new Promise((_, reject) => {
    onAbort = () => reject(new Error("aborted"));
    signal?.addEventListener("abort", onAbort, { once: true });
  });

  try {
    for (;;) {
      let timer;
      const idle = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("CDN stalled")), CHUNK_IDLE_TIMEOUT_MS);
      });
      let result;
      try {
        result = await Promise.race([reader.read(), idle, aborted]);
      } finally {
        clearTimeout(timer);
      }
      const { done, value } = result;
      if (done) break;
      yield value;
    }
  } finally {
    // In the `finally`, not a `catch`, because the common exit through here is not a throw at all:
    // when `pipeline` destroys its source — a disk error, or `counted()` refusing an aborted job —
    // `Readable.from` closes the generator with `return()`, which runs only `finally`. Cancelling in
    // the `catch` alone leaves that response's body undrained and its socket out of the pool until
    // the CDN closes it. On a body that already ran to completion this is a no-op.
    await reader.cancel().catch(() => {});
    if (signal && onAbort) signal.removeEventListener("abort", onAbort);
  }
}

/**
 * Streams an async iterable of byte chunks into `filePath`, honouring back-pressure so a slow
 * disk never lets the CDN outrun the write. Counts the bytes as they pass and resolves with the
 * total once the file is closed. `pipeline` propagates a stall or abort from the source (it
 * destroys the file stream) and rejects if the write itself fails.
 */
/**
 * @param {AsyncIterable<Uint8Array>} chunks
 * @param {string} filePath
 * @param {AbortSignal | null | undefined} signal
 * @param {((bytes: number, total: number | null) => void) | undefined} onProgress
 * @param {number | null} [total]
 * @returns {Promise<number>}
 */
async function writeChunksToFile(chunks, filePath, signal, onProgress, total = null) {
  let written = 0;
  async function* counted() {
    for await (const chunk of chunks) {
      if (signal?.aborted) throw new Error("aborted");
      written += chunk.length;
      onProgress?.(written, total);
      yield chunk;
    }
  }
  await pipeline(counted(), fs.createWriteStream(filePath));
  return written;
}

/**
 * Removes a file that must never be renamed into place. Used for every failed attempt, since a
 * half-written clip that survives is a clip the next attempt would append nothing to and a person
 * browsing the output folder would mistake for a saved one.
 */
/** @param {string} filePath */
async function discard(filePath) {
  await fs.promises.rm(filePath, { force: true }).catch(() => {});
}

/** True when the failure came from the disk rather than the network, so refetching won't help. */
/** @param {{ code?: string }} error */
function isDiskFailure(error) {
  return ["ENOSPC", "EACCES", "EPERM", "EROFS", "ENAMETOOLONG", "ENOENT"].includes(error?.code ?? "");
}

/**
 * Fetch one clip and write it straight to `filePath`, piece by piece — never holding the whole
 * file in memory. Big clips use the parallel byte-range path, small ones a single request; the
 * choice is made from the size the CDN itself reports, not the one the browser claimed. This is
 * what lets a save of any size run inside a fixed memory budget.
 *
 * The caller owns `filePath` (it should be a temp name it renames into place on success) and is
 * responsible for deleting it if this throws, since a half-written file is left behind.
 * `onProgress(bytesWritten, total)` is called as chunks land, if provided.
 *
 * A big clip whose pieces go wrong is retried as one plain stream. Medal's CDN answers ranges most
 * of the time, but a proxy in the way, a CDN that starts refusing the `Range` header, or one that
 * answers a window wrongly all take the whole clip down with them — and a single request needs
 * none of that to work. The partial file from the failed attempt is deleted first, so the retry
 * writes from byte zero rather than on top of whatever the pieces had already stitched.
 */
/**
 * @param {string} target
 * @param {number | null} claimedSize
 * @param {AbortSignal | null | undefined} signal
 * @param {string} filePath
 * @param {((bytes: number, total: number | null) => void) | undefined} onProgress
 * @returns {Promise<number>}
 */
export async function writeClipToDisk(target, claimedSize, signal, filePath, onProgress) {
  const claimed = typeof claimedSize === "number" && Number.isFinite(claimedSize) && claimedSize > 0 ? claimedSize : null;
  // Splitting a file only works if the size it was split at is the real one. The claim comes from
  // a page the browser may have had open for an hour, and one that's too small plans a short
  // file: every part still comes back 206, nothing looks wrong, and a truncated clip is renamed
  // into place as a success. So the CDN's own answer is what the parts are planned from, and it
  // doubles as the "this file won't split" signal. (A clip too small to bother splitting skips
  // the extra round trip — there the claim only drives the progress bar, and whatever arrives is
  // the whole file.)
  const total = claimed ?? (await probeTotal(target, signal));

  if (total >= MULTIPART_MIN_BYTES) {
    const size = claimed ? await probeTotal(target, signal) : total;
    if (size >= MULTIPART_MIN_BYTES) {
      try {
        return await writeRanged(target, size, signal, filePath, onProgress);
      } catch (/** @type {any} */ error) {
        // A cancelled save doesn't want a second attempt, and a disk that refused the write will
        // refuse it again — both are the caller's problem, not the CDN's.
        if (signal?.aborted || isDiskFailure(error)) throw error;
        // Only a CDN that answered the *range* wrongly is a reason to change tactics. Anything else
        // — a stalled piece, a socket that died, a truncated body — is a network failure, and the
        // same request is worth making again rather than a second whole-file attempt with a
        // different shape. Falling back on any error let one bad CDN moment cost four full reads of
        // the same clip: ranged, single, then both again when `saveClip` retried with a fresh url,
        // each with its own 30s idle timeout.
        if (!(error instanceof RangeMismatchError)) throw error;
        // Worth a warn rather than a debug line: it's the visible symptom of a CDN that has started
        // mis-answering ranges, and the reason a save took twice as long as it should have.
        log.warn("ranged fetch failed, retrying as one stream", {
          url: redactUrl(target),
          bytes: size,
          error: error.message,
        });
        // The pieces that landed are a prefix of the file at best, and the single-stream path
        // writes from byte zero — so what's on disk now is only ever a partial clip.
        await discard(filePath);
      }
    } else {
      // The CDN's answer disagreed with the browser's claim and put the clip under the split
      // threshold. Worth a line: it's the reason a save is slower than it looks like it should be.
      log.debug("fetch single (CDN size under split threshold)", { url: redactUrl(target), bytes: size });
    }
  }

  return writeSingle(target, total, claimed, signal, filePath, onProgress);
}

/**
 * The parallel byte-range path: fetch the file in pieces and write them out in order.
 *
 * `total` is the size the CDN itself stated, and it is passed down to every piece so each one can
 * be checked against it — a file that changed length mid-download can't be stitched back together,
 * because the piece boundaries no longer line up with the file's.
 */
/**
 * @param {string} target
 * @param {number} total
 * @param {AbortSignal | null | undefined} signal
 * @param {string} filePath
 * @param {((bytes: number, total: number | null) => void) | undefined} onProgress
 * @returns {Promise<number>}
 */
async function writeRanged(target, total, signal, filePath, onProgress) {
  log.debug("fetch split", { url: redactUrl(target), bytes: total });
  const started = Date.now();
  const written = await writeChunksToFile(rangeParts(target, total, signal), filePath, signal, onProgress, total);
  // The pieces are each checked on the way in, so a shortfall here means the writer lost bytes
  // between the piece and the disk — still a truncated clip, and still never a saved one.
  if (written !== total) {
    throw new Error(`CDN sent ${written} of ${total} bytes for this clip`);
  }
  log.debug("fetch split done", { url: redactUrl(target), bytes: written, ms: Date.now() - started });
  return written;
}

/**
 * The single-request path: one plain GET of the whole file, streamed to disk.
 *
 * Also the fallback for a ranged fetch that went wrong, which is why it re-checks everything the
 * ranged path checked rather than trusting the earlier probe.
 */
/**
 * @param {string} target
 * @param {number} total
 * @param {number | null} claimed
 * @param {AbortSignal | null | undefined} signal
 * @param {string} filePath
 * @param {((bytes: number, total: number | null) => void) | undefined} onProgress
 * @returns {Promise<number>}
 */
async function writeSingle(target, total, claimed, signal, filePath, onProgress) {
  return withCdnSlot(async () => {
    const upstream = await fetchVideo(target, undefined, signal);
    // Only a whole file may be written. `fetchVideo` follows the redirects it will follow, so
    // anything still 3xx here is a hop with no Location to follow; 204 says "there's no body"; and
    // a 4xx/5xx is an error page whose few hundred bytes would land as a playable-looking clip.
    if (upstream.status !== 200) {
      // Named by status, because "CDN responded 403" tells a person nothing they can act on, and
      // 403 and 404 are two different problems with two different fixes.
      const why =
        upstream.status === 401 || upstream.status === 403
          ? "The signed link for this clip has expired or was refused"
          : upstream.status === 404
            ? "This clip is no longer on Medal's CDN"
            : "";
      await drainBody(upstream);
      throw new Error(why ? `${why} (CDN responded ${upstream.status}).` : `CDN responded ${upstream.status}.`);
    }
    // The CDN's own statement of the file's length, which unlike the page's claim arrived with these
    // bytes. A truncated body — a proxy that gave up, a CDN that closed the stream early — otherwise
    // looks exactly like a short clip, and a short clip is what gets renamed and counted as done.
    const stated = Number(upstream.headers.get("content-length"));
    const expected = Number.isFinite(stated) && stated > 0 ? stated : null;
    const written = await writeChunksToFile(
      bodyChunks(upstream, signal),
      filePath,
      signal,
      onProgress,
      expected ?? total ?? claimed,
    );
    if (expected !== null && written !== expected) {
      throw new Error(`CDN sent ${written} of ${expected} bytes for this clip`);
    }
    // A body that arrives empty is not a short clip, it is no clip: `saveClip` renames whatever this
    // resolves to straight into the output folder and counts the clip as saved, so a 0-byte response
    // would land as a playable-looking file and never be retried. The length check above cannot catch
    // it — a header truthfully saying `0` is deliberately not a usable expectation, and a response
    // with no header at all has nothing to check against.
    if (written === 0) throw new Error("The CDN sent an empty body for this clip.");
    return written;
  }, signal);
}
