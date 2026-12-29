// @ts-check

import fs from "node:fs";
import { Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { LOOKAHEAD_PARTS } from "../config.js";
import { fetchVideo, fetchRange, withCdnSlot, checkContentRange, RangeMismatchError, finalUrlOf } from "./client.js";
import { downloadMemory } from "./memory-budget.js";
import { drainBody } from "../utils/response.js";
import { createLogger, redactUrl } from "../log.js";
import { isValidSize } from "../../shared/queue-limit.js";

const log = createLogger("cdn");

/** Below this a clip isn't worth splitting; the extra requests cost more than they save. */
export const MULTIPART_MIN_BYTES = 8 << 20;
const MIN_CHUNK_BYTES = 2 << 20;
const MAX_CHUNK_BYTES = 8 << 20;
/** Aim for this many pieces. */
const TARGET_PARTS = 16;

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
      return total > 0 ? total : 0;
    } catch (error) {
      if (error instanceof RangeMismatchError) return 0;
      throw error;
    } finally {
      await drainBody(upstream, { signal });
    }
  }, signal);
}

/**
 * Yield the file's bytes in order while keeping several ranged requests in flight.
 *
 * Pieces are launched as soon as they can be — not as soon as the browser has swallowed the
 * previous one — otherwise the pipeline starves: writing an 8 MB piece to a slow reader takes
 * seconds, and every CDN socket sits idle meanwhile. The process-wide byte budget includes both
 * in-flight pieces and buffered pieces, so simultaneous clips share the same memory ceiling.
 */
/**
 * @param {string} target
 * @param {number} total
 * @param {AbortSignal | null | undefined} signal
 * @returns {AsyncGenerator<{ bytes: Uint8Array, reservation: import("./memory-budget.js").Reservation }>}
 */
async function* rangeParts(target, total, signal) {
  if (signal?.aborted) throw new Error("aborted");
  // A budget smaller than the usual minimum part size must still be able to make progress.
  const partSize = Math.min(
    MAX_CHUNK_BYTES,
    downloadMemory.limit,
    Math.max(Math.min(MIN_CHUNK_BYTES, downloadMemory.limit), Math.ceil(total / TARGET_PARTS)),
  );
  const partCount = Math.ceil(total / partSize);
  /** index -> { bytes, reservation } or { error } */
  /** @type {Map<number, { bytes?: Uint8Array | null, reservation?: import("./memory-budget.js").Reservation, error?: unknown }>} */
  const settled = new Map();
  /** @type {Set<import("./memory-budget.js").Reservation>} */
  const reservations = new Set();
  /** @type {(() => void) | null} */
  let wake = null;
  let next = 0;
  let inFlight = 0;
  let closed = false;
  /** The first error, which is the one worth reporting — everything after it is its knock-on. */
  /** @type {unknown} */
  let failure = null;

  const parts = new AbortController();
  const abort = () => parts.abort(signal?.reason);
  signal?.addEventListener("abort", abort, { once: true });

  const notify = () => {
    const resolve = wake;
    wake = null;
    if (resolve) resolve();
  };

  /** @param {import("./memory-budget.js").Reservation} reservation */
  const releaseReservation = (reservation) => {
    if (!reservations.delete(reservation)) return;
    downloadMemory.release(reservation);
  };

  /** @param {unknown} error */
  const fail = (error) => {
    failure ??= error;
    abort();
    notify();
  };

  /**
   * @param {number} index
   * @param {number} start
   * @param {number} last
   */
  const launch = async (index, start, last) => {
    let reservation;
    try {
      reservation = await downloadMemory.acquire(last - start + 1, parts.signal);
      reservations.add(reservation);
      if (closed) {
        releaseReservation(reservation);
        return;
      }
      const bytes = await fetchRange(target, start, last, parts.signal, { total });
      if (closed) {
        releaseReservation(reservation);
        return;
      }
      if (!bytes) releaseReservation(reservation);
      settled.set(index, bytes ? { bytes, reservation } : { bytes: null });
    } catch (error) {
      if (reservation) releaseReservation(reservation);
      if (!closed) {
        settled.set(index, { error });
        fail(error);
      }
    } finally {
      inFlight--;
      notify();
    }
  };

  const maybeLaunch = () => {
    while (!closed && !failure && next < partCount && inFlight < LOOKAHEAD_PARTS) {
      const index = next++;
      const start = index * partSize;
      const last = Math.min(total - 1, start + partSize - 1);
      inFlight++;
      void launch(index, start, last);
    }
  };

  try {
    maybeLaunch();

    for (let index = 0; index < partCount; index++) {
      for (;;) {
        if (failure) throw failure;
        if (settled.has(index)) break;
        await new Promise((/** @type {(value: void) => void} */ resolve) => {
          wake = resolve;
        });
      }

      const result = /** @type {{ bytes?: Uint8Array | null, reservation?: import("./memory-budget.js").Reservation, error?: unknown }} */ (settled.get(index));
      settled.delete(index);
      if (result.error) throw result.error;
      if (!result.bytes || !result.reservation) {
        throw new RangeMismatchError(`the CDN stopped honouring Range at piece ${index}`);
      }
      maybeLaunch();
      // The writer owns this reservation from here on. The generator only cleans up reservations
      // that have not yet been handed to it when the stream closes.
      reservations.delete(result.reservation);
      yield { bytes: result.bytes, reservation: result.reservation };
    }
  } finally {
    closed = true;
    abort();
    signal?.removeEventListener("abort", abort);
    for (const reservation of [...reservations]) releaseReservation(reservation);
    notify();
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
  if (signal?.aborted) {
    await response.body?.cancel().catch(() => {});
    throw new Error("aborted");
  }
  if (!response.body) return;
  const reader = response.body.getReader();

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
 * @param {AsyncIterable<Uint8Array | { bytes: Uint8Array, reservation?: import("./memory-budget.js").Reservation }>} chunks
 * @param {string} filePath
 * @param {AbortSignal | null | undefined} signal
 * @param {((bytes: number, total: number | null) => void) | undefined} onProgress
 * @param {number | null} [total]
 * @returns {Promise<number>}
 */
async function writeChunksToFile(chunks, filePath, signal, onProgress, total = null) {
  let written = 0;
  /** @type {Set<import("./memory-budget.js").Reservation>} */
  const pending = new Set();
  /** @param {import("./memory-budget.js").Reservation} reservation */
  const release = (reservation) => {
    if (!pending.delete(reservation)) return;
    downloadMemory.release(reservation);
  };

  async function* counted() {
    for await (const chunk of chunks) {
      const writeChunk = chunk instanceof Uint8Array ? { bytes: chunk } : chunk;
      if (writeChunk.reservation) pending.add(writeChunk.reservation);
      try {
        if (signal?.aborted) throw new Error("aborted");
        written += writeChunk.bytes.length;
        onProgress?.(written, total);
      } catch (error) {
        if (writeChunk.reservation) release(writeChunk.reservation);
        throw error;
      }
      yield writeChunk;
    }
  }

  const output = fs.createWriteStream(filePath);
  const destination = new Writable({
    objectMode: true,
    write(chunk, _encoding, callback) {
      const reservation = chunk.reservation;
      /** @param {any} error */
      const done = (error) => {
        if (reservation) release(reservation);
        callback(error);
      };
      try {
        output.write(chunk.bytes, done);
      } catch (error) {
        done(error);
      }
    },
    final(callback) {
      output.end(callback);
    },
    destroy(error, callback) {
      for (const reservation of [...pending]) release(reservation);
      output.destroy();
      callback(error);
    },
  });
  output.on("error", (error) => destination.destroy(error));
  const onAbort = () => destination.destroy(new Error("aborted"));
  signal?.addEventListener("abort", onAbort, { once: true });

  try {
    await pipeline(counted(), destination);
  } finally {
    if (signal) signal.removeEventListener("abort", onAbort);
    for (const reservation of [...pending]) release(reservation);
    output.destroy();
  }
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
export function isDiskFailure(error) {
  return ["ENOSPC", "EACCES", "EPERM", "EROFS", "ENAMETOOLONG", "ENOENT", "ENOTDIR"].includes(error?.code ?? "");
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
 * A big clip whose range responses are malformed is retried as one plain stream. Network and disk
 * failures are not retried this way. The partial file from the failed attempt is deleted first, so
 * the retry writes from byte zero rather than on top of whatever the pieces had already stitched.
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
  const claimed = isValidSize(claimedSize) && claimedSize > 0 ? claimedSize : null;
  const total = claimed ?? (await probeTotal(target, signal));
  // A positive probe result is authoritative for the fallback too. A queue claim is not: it may be
  // stale, and the plain response is allowed to correct it.
  let expectedTotal = !claimed && total > 0 ? total : null;

  if (total >= MULTIPART_MIN_BYTES) {
    const size = claimed ? await probeTotal(target, signal) : total;
    if (size > 0) expectedTotal = size;
    if (size >= MULTIPART_MIN_BYTES) {
      try {
        return await writeRanged(target, size, signal, filePath, onProgress);
      } catch (/** @type {any} */ error) {
        if (signal?.aborted || isDiskFailure(error)) throw error;
        if (!(error instanceof RangeMismatchError)) throw error;
        log.warn("Ranged fetch failed; retrying as one stream", {
          url: redactUrl(target),
          bytes: size,
          error: error.message,
        });
        await discard(filePath);
      }
    } else {
      log.debug("Fetching one stream because the CDN size is below the split threshold", { url: redactUrl(target), bytes: size });
    }
  }

  const written = await writeSingle(target, total, claimed, signal, filePath, onProgress);
  if (expectedTotal !== null && written !== expectedTotal) {
    throw new Error(`CDN sent ${written} of ${expectedTotal} bytes for this clip`);
  }
  return written;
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
  log.debug("Fetching file in byte ranges", { url: redactUrl(target), bytes: total });
  const started = Date.now();
  const written = await writeChunksToFile(rangeParts(target, total, signal), filePath, signal, onProgress, total);
  if (written !== total) {
    throw new Error(`CDN sent ${written} of ${total} bytes for this clip`);
  }
  log.debug("Ranged fetch complete", { url: redactUrl(target), bytes: written, ms: Date.now() - started });
  return written;
}

/**
 * The single-request path: one plain GET of the whole file, streamed to disk.
 *
 * Also the fallback for a range mismatch, which is why it re-checks everything the ranged path
 * checked rather than trusting the earlier probe.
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
    try {
      if (upstream.status !== 200) {
        const why =
          upstream.status === 401 || upstream.status === 403
            ? "The signed link for this clip has expired or was refused"
            : upstream.status === 404
              ? "This clip is no longer on Medal's CDN"
              : "";
        await drainBody(upstream, { signal });
        throw new Error(why ? `${why} (CDN responded ${upstream.status}).` : `CDN responded ${upstream.status}.`);
      }
      const rawLength = upstream.headers.get("content-length");
      const stated = rawLength === null ? NaN : Number(rawLength);
      const expected = rawLength !== null && /^\d+$/.test(rawLength.trim()) && Number.isSafeInteger(stated) && stated >= 0 ? stated : null;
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
      if (written === 0) throw new Error("The CDN sent an empty body for this clip.");
      return written;
    } catch (error) {
      if (error && typeof error === "object") {
        /** @type {any} */ (error).finalUrl = finalUrlOf(upstream) || target;
      }
      throw error;
    }
  }, signal);
}
