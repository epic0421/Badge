// @ts-check
// Asking the CDN how big a clip's file is.
//
// Medal's API doesn't report file sizes anywhere, so the only way to learn one is to ask the
// CDN. A 1-byte range request is the cheapest way to get a `content-range` header back without
// pulling the video down.
//
// The request itself is `fetchVideo`, the one the download path uses, so a probe can't be bounced
// off-host by a redirect: a size learned from a host we'd refuse to download a clip from is worse
// than no size at all.
//
// Probes deliberately skip the CDN socket pool: a one-byte request holds its socket for
// milliseconds, and the fetch job runs them many-wide on purpose (see ../jobs/add-jobs.js).
//
// Two answers, and the difference between them is the reason they aren't both `0`:
//
//   a number — the CDN stated a size (0 meaning "it answered and says there's nothing here").
//   null     — nobody stated one: a network failure, or a status that isn't a file at all.
//
// A size pass writes its answer into the stored grid and marks the clip settled, which is what stops
// the next pass asking again. A 403 or 404 from an expired signed link is not "this clip is 0 bytes"
// — its body is a few hundred bytes of error page, and a size read off that would leave the
// queue's total permanently short with nothing left to retry it. So a probe that never got a
// file answers `null`, and the caller leaves the clip owed.

import { fetchVideo } from "./client.js";

// The CDN occasionally kills a concurrent HTTP/2 probe stream ("NGHTTP2_INTERNAL_ERROR"), and a
// swallowed failure would silently count that clip as 0 bytes and leave the queue total short.
// Probes are one byte, so retrying is nearly free.
const PROBE_ATTEMPTS = 3;

/**
 * The only two statuses that state a length.
 *
 * 206 is what a range request should get, and `content-range`'s total is the whole file. 200 means
 * the CDN ignored the Range header and is describing the entire file with `content-length`.
 * Everything else — 204, a 3xx that never got followed, any 4xx or 5xx — is a response *about* the
 * file rather than the file, and its headers say nothing about how long the file is.
 */
const SIZE_BEARING = new Set([200, 206]);

/**
 * True when a status says "asking again is pointless".
 *
 * A 4xx other than the two that mean "later" is permanent for this url — the signature has expired
 * or the object is gone — and two more one-byte requests won't change that. Every other non-answer
 * gets the full retry budget, which is what the three attempts are for.
 *
 * @param {number} status
 * @returns {boolean}
 */
function isPermanent(status) {
  return status >= 400 && status < 500 && status !== 408 && status !== 429;
}

/**
 * A clip's file size in bytes, or `null` if the CDN never stated one.
 *
 * `null` is not `0` — see the header. A caller must leave a clip it got `null` for unsettled, so a
 * later pass can ask again with a fresher url.
 *
 * @param {string} videoUrl
 * @param {AbortSignal | null} [signal]
 * @returns {Promise<number | null>}
 */
export async function probeSize(videoUrl, signal) {
  for (let attempt = 1; ; attempt++) {
    const { size, retryable } = await probeOnce(videoUrl, signal);
    if (size !== null) return size;
    // A cancelled caller shouldn't sit through the backoff, and shouldn't pay for a probe it has
    // stopped wanting: `fetchVideo` refuses an already-aborted signal, so without this check the
    // loop would spin through its remaining attempts and their sleeps for nothing.
    if (!retryable || signal?.aborted || attempt >= PROBE_ATTEMPTS) return null;
    // Back off a little; the CDN resets are usually a brief reaction to concurrent load.
    await new Promise((resolve) => setTimeout(resolve, 250 * attempt));
  }
}

/**
 * A header's byte count, or null when it doesn't state one.
 *
 * `Number("")` and `Number(null)` are both 0, so a header that simply wasn't sent would read as a
 * zero-byte file — which is exactly the settled answer we must not invent. Hence the explicit
 * presence check, and the digit check rather than a bare `Number.isFinite`.
 *
 * @param {string | null} header
 * @returns {number | null}
 */
function byteCount(header) {
  if (header === null || !/^\d+$/.test(header.trim())) return null;
  return Number(header);
}

/**
 * `{ size }` when the CDN stated one; otherwise `{ size: null, retryable }`.
 *
 * @typedef {{ size: number, retryable?: undefined } | { size: null, retryable: boolean }} ProbeResult
 */

/**
 * One attempt. `retryable` is only meaningful alongside a `null`: it says whether another attempt
 * could plausibly get an answer, which is what stops the caller burning its budget on a 404.
 *
 * @param {string} videoUrl
 * @param {AbortSignal | null | undefined} signal
 * @returns {Promise<ProbeResult>}
 */
async function probeOnce(videoUrl, signal) {
  let upstream;
  try {
    upstream = await fetchVideo(videoUrl, "bytes=0-0", signal);
  } catch {
    // Includes a redirect off the CDN host, which is a refusal to answer rather than an answer.
    // Worth another try: the stream resets this catches are transient.
    return { size: null, retryable: true };
  }

  // Never read the body, but do release the socket so the pool can be reused. A cleanup that fails
  // is not worth reporting in place of the answer already in hand.
  try {
    await upstream.body?.cancel();
  } catch {
    /* the socket goes back to the pool either way */
  }

  if (!SIZE_BEARING.has(upstream.status)) return { size: null, retryable: !isPermanent(upstream.status) };

  if (upstream.status === 206) {
    // "bytes 0-0/43637588" — the part after the slash is the whole file.
    //
    // A 206 that doesn't say is *not* retried: whether the CDN echoes `content-range` is a property
    // of how it answers, so a second attempt buys the same headers and two more requests. It's still
    // not a size — the clip is left owed rather than settled at 0, which is the thing that matters.
    const total = byteCount(/\/(\d+)\s*$/.exec(upstream.headers.get("content-range") || "")?.[1] ?? null);
    return total === null ? { size: null, retryable: false } : { size: total };
  }

  // No range support: a plain content-length still tells us the size. Absent (a chunked body) means
  // the CDN won't state one, and for the same reason that's not worth asking twice.
  const length = byteCount(upstream.headers.get("content-length"));
  return length === null ? { size: null, retryable: false } : { size: length };
}
