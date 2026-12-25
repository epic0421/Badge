// @ts-check

import { fetchVideo } from "./client.js";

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
    if (!retryable || signal?.aborted || attempt >= PROBE_ATTEMPTS) return null;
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
    return { size: null, retryable: true };
  }

  try {
    await upstream.body?.cancel();
  } catch {
  }

  if (!SIZE_BEARING.has(upstream.status)) return { size: null, retryable: !isPermanent(upstream.status) };

  if (upstream.status === 206) {
    const total = byteCount(/\/(\d+)\s*$/.exec(upstream.headers.get("content-range") || "")?.[1] ?? null);
    return total === null ? { size: null, retryable: false } : { size: total };
  }

  const length = byteCount(upstream.headers.get("content-length"));
  return length === null ? { size: null, retryable: false } : { size: length };
}
