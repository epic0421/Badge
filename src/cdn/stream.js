// Turning one CDN video into one continuous HTTP response, as fast as Medal allows.
//
// Medal's CDN throttles every connection to about 2.5 MB/s, but lets us reach roughly
// 6.25 MB/s in total — so a big clip goes more than twice as fast when it's fetched in
// several byte ranges at once. Doing this in the browser doesn't work: it only keeps six
// HTTP/1.1 connections open to us and spends most of those on other clips. So the browser
// asks us to fan a single clip out, and we stitch the pieces back together and stream them
// on as one ordinary response. The browser sees nothing unusual.
//
// Which url we may fetch, how redirects are policed and how the sockets are budgeted all
// live in ./client.js; this file is only about assembling the response. The route that
// decides between the plain and split paths is ../routes/proxy.js.

import fs from "node:fs";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { LOOKAHEAD_PARTS, MAX_BUFFERED_BYTES } from "../config.js";
import { fetchVideo, fetchRange, withCdnSlot } from "./client.js";
import { createLogger, redactUrl } from "../log.js";

const log = createLogger("cdn");

/** Below this a clip isn't worth splitting; the extra requests cost more than they save. */
export const MULTIPART_MIN_BYTES = 8 << 20;
const MIN_CHUNK_BYTES = 2 << 20;
const MAX_CHUNK_BYTES = 8 << 20;
/** Aim for this many pieces. */
const TARGET_PARTS = 16;
// LOOKAHEAD_PARTS (pieces fetched ahead of the browser) and MAX_BUFFERED_BYTES are env-tunable
// and live in ../config.js.

/** Stream `upstream` on to the browser and tear the CDN socket down when they part. */
function pipeThrough(upstream, response) {
  const headers = {
    "content-type": upstream.headers.get("content-type") || "video/mp4",
    "cache-control": "no-store",
    "accept-ranges": "bytes",
  };
  const length = upstream.headers.get("content-length");
  if (length) headers["content-length"] = length;
  const contentRange = upstream.headers.get("content-range");
  if (contentRange) headers["content-range"] = contentRange;

  response.writeHead(upstream.status, headers);
  if (!upstream.body) {
    response.end();
    return;
  }

  const source = Readable.fromWeb(upstream.body).on("error", () => response.destroy());
  // If the browser goes away mid-stream (cancelled download, timed-out probe), tear the
  // upstream fetch down too so we don't leave a CDN socket dangling.
  response.on("close", () => {
    source.destroy();
    upstream.body?.cancel().catch(() => {});
  });
  source.pipe(response);
}

/** One plain request/response, exactly what we did before we could split clips up. */
export async function passthrough(target, response, range) {
  const upstream = await withCdnSlot(() => fetchVideo(target, range));
  pipeThrough(upstream, response);
}

/**
 * Ask the CDN how big the file is and whether it will honour Range requests.
 * Returns 0 when it won't (or we can't tell), which means "just stream it".
 *
 * `signal` is optional: a probe that's queued behind a full socket pool is exactly as cancellable
 * as the fetch it precedes, and a cancelled save shouldn't spend a slot on one more probe.
 */
export async function probeTotal(target, signal) {
  return withCdnSlot(async () => {
    const upstream = await fetchVideo(target, "bytes=0-0", signal);
    try {
      if (upstream.status !== 206) return 0;
      // "bytes 0-0/43637588" — the part after the slash is the whole file.
      const match = /\/(\d+)\s*$/.exec(upstream.headers.get("content-range") || "");
      return match ? Number(match[1]) : 0;
    } finally {
      await upstream.body?.cancel().catch(() => {});
    }
  });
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
async function* rangeParts(target, total, signal) {
  const partSize = Math.min(MAX_CHUNK_BYTES, Math.max(MIN_CHUNK_BYTES, Math.ceil(total / TARGET_PARTS)));
  const partCount = Math.ceil(total / partSize);
  const settled = new Map(); // index -> { bytes } or { error }
  let wake = null;
  let next = 0;
  let inFlight = 0;
  let buffered = 0;

  const notify = () => {
    const resolve = wake;
    wake = null;
    if (resolve) resolve();
  };

  const maybeLaunch = () => {
    while (next < partCount && inFlight < LOOKAHEAD_PARTS && buffered < MAX_BUFFERED_BYTES) {
      const index = next++;
      const start = index * partSize;
      const last = Math.min(total - 1, start + partSize - 1);
      inFlight++;
      fetchRange(target, start, last, signal).then(
        (bytes) => {
          inFlight--;
          buffered += bytes?.length || 0;
          settled.set(index, { bytes });
          notify();
        },
        (error) => {
          inFlight--;
          settled.set(index, { error });
          notify();
        },
      );
    }
  };

  maybeLaunch();

  for (let index = 0; index < partCount; index++) {
    for (;;) {
      if (settled.has(index)) break;
      // A piece that failed before ours can never be delivered in order, so stop now rather
      // than waiting out the idle timeout on the one we're blocked behind.
      for (const [earlier, result] of settled) {
        if (result.error && earlier < index) throw result.error;
      }
      await new Promise((resolve) => {
        wake = resolve;
      });
    }

    const result = settled.get(index);
    settled.delete(index);
    if (result.error) throw result.error;
    if (!result.bytes) throw new Error("CDN ignored the Range request");
    buffered -= result.bytes.length;
    maybeLaunch();
    yield result.bytes;
  }
}

/** A piece that stops delivering bytes for this long is abandoned (mirrors client.js). */
const CHUNK_IDLE_TIMEOUT_MS = 30_000;

/**
 * Yields a response body chunk by chunk, giving up if it stalls or `signal` aborts. The
 * per-chunk idle timer resets on every chunk, so a slow-but-alive file is never killed while
 * one that has actually stopped fails fast instead of hanging the caller.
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
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    if (signal && onAbort) signal.removeEventListener("abort", onAbort);
  }
}

/**
 * Streams an async iterable of byte chunks into `filePath`, honouring back-pressure so a slow
 * disk never lets the CDN outrun the write. Counts the bytes as they pass and resolves with the
 * total once the file is closed. `pipeline` propagates a stall or abort from the source (it
 * destroys the file stream) and rejects if the write itself fails.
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
 * Fetch one clip and write it straight to `filePath`, piece by piece — never holding the whole
 * file in memory. Big clips use the parallel byte-range path, small ones a single request, the
 * same split the /proxy route uses; the difference from the proxy is that bytes go to disk as they
 * arrive instead of back to the browser. This is what lets a save of any size run inside a fixed
 * memory budget.
 *
 * The caller owns `filePath` (it should be a temp name it renames into place on success) and is
 * responsible for deleting it if this throws, since a half-written file is left behind.
 * `onProgress(bytesWritten, total)` is called as chunks land, if provided.
 */
export async function writeClipToDisk(target, claimedSize, signal, filePath, onProgress) {
  const claimed = Number.isFinite(claimedSize) && claimedSize > 0 ? claimedSize : null;
  // Splitting a file only works if the size it was split at is the real one. The claim comes from
  // a page the browser may have had open for an hour, and one that's too small plans a short
  // file: every part still comes back 206, nothing looks wrong, and a truncated clip is renamed
  // into place as a success. So the CDN's own answer is what the parts are planned from, and it
  // doubles as the "this file won't split" signal. (A clip too small to bother splitting skips
  // the extra round trip — there the claim only drives the progress bar, and whatever arrives is
  // the whole file.)
  const total = claimed ?? await probeTotal(target, signal);

  if (total >= MULTIPART_MIN_BYTES) {
    const size = claimed ? await probeTotal(target, signal) : total;
    if (size >= MULTIPART_MIN_BYTES) {
      log.debug("fetch split", { url: redactUrl(target), bytes: size });
      const started = Date.now();
      const written = await writeChunksToFile(rangeParts(target, size, signal), filePath, signal, onProgress, size);
      if (written !== size) {
        throw new Error(`CDN sent ${written} of ${size} bytes for this clip`);
      }
      log.debug("fetch split done", { url: redactUrl(target), bytes: written, ms: Date.now() - started });
      return written;
    }
    // The CDN's answer disagreed with the browser's claim and put the clip under the split
    // threshold. Worth a line: it's the reason a save is slower than it looks like it should be.
    log.debug("fetch single (CDN size under split threshold)", { url: redactUrl(target), bytes: size });
  }

  return withCdnSlot(async () => {
    const upstream = await fetchVideo(target, undefined, signal);
    if (upstream.status >= 400) {
      await upstream.body?.cancel().catch(() => {});
      throw new Error(`CDN responded ${upstream.status}`);
    }
    return writeChunksToFile(bodyChunks(upstream, signal), filePath, signal, onProgress, total);
  });
}

/** Resolves when the response has room again, or immediately if the browser went away. */
function drained(response) {
  return new Promise((resolve) => {
    const finish = () => {
      response.off("drain", finish);
      response.off("close", finish);
      response.off("error", finish);
      resolve();
    };
    response.once("drain", finish);
    response.once("close", finish);
    response.once("error", finish);
  });
}

/** Fetch `target` in parallel pieces and write them out as a single continuous stream. */
export async function pipeMultipart(target, total, response) {
  const controller = new AbortController();
  // The browser giving up mid-download is the only reason to stop early. Note this is the
  // *response*'s close, not the request's — a bodyless GET completes its request stream
  // immediately, which would abort us before we'd sent anything.
  response.on("close", () => controller.abort());

  response.writeHead(200, {
    "content-type": "video/mp4",
    "content-length": String(total),
    "cache-control": "no-store",
    "accept-ranges": "bytes",
  });

  try {
    for await (const bytes of rangeParts(target, total, controller.signal)) {
      if (response.destroyed || response.writableEnded) return;
      if (!response.write(bytes)) await drained(response);
    }
  } catch (error) {
    // A truncated file is worse than a failed one, so the response is destroyed rather than
    // ended: the browser reports the download as broken instead of saving half a clip.
    if (!response.destroyed && !response.writableEnded) {
      log.error("multipart download failed", { url: redactUrl(target), error: error?.message || error });
      response.destroy();
      return;
    }
  }
  if (!response.destroyed && !response.writableEnded) response.end();
}
