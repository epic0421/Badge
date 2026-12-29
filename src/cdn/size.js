// @ts-check

import { fetchVideo, withCdnSlot, checkContentRange, RangeMismatchError } from "./client.js";
import { drainBody } from "../utils/response.js";
import { isValidSize } from "../../shared/queue-limit.js";

const PROBE_ATTEMPTS = 3;

/** Statuses that can provide a file length. */
const SIZE_BEARING = new Set([200, 206]);

/**
 * Whether a status makes retries pointless.
 *
 * @param {number} status
 * @returns {boolean}
 */
function isPermanent(status) {
  return status >= 400 && status < 500 && status !== 408 && status !== 429;
}

/**
 * Probe a clip size, returning null when unknown.
 *
 * @param {string} videoUrl
 * @param {AbortSignal | null} [signal]
 * @returns {Promise<number | null>}
 */
export async function probeSize(videoUrl, signal) {
  for (let attempt = 1; ; attempt++) {
    let result;
    try {
      result = await withCdnSlot(() => probeOnce(videoUrl, signal), signal);
    } catch (error) {
      if (signal?.aborted) return null;
      throw error;
    }
    const { size, retryable } = result;
    if (size !== null) return size;
    if (!retryable || signal?.aborted || attempt >= PROBE_ATTEMPTS) return null;
    await new Promise((resolve) => setTimeout(resolve, 250 * attempt));
  }
}

/**
 * Parse a byte-count header without treating missing values as zero.
 *
 * @param {string | null} header
 * @returns {number | null}
 */
function byteCount(header) {
  if (header === null || !/^\d+$/.test(header.trim())) return null;
  const value = Number(header);
  return isValidSize(value) ? value : null;
}

/** @typedef {{ size: number, retryable?: undefined } | { size: null, retryable: boolean }} ProbeResult */

/**
 * Make one probe attempt.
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
    await drainBody(upstream, { signal });
  } catch {
  }

  if (!SIZE_BEARING.has(upstream.status)) return { size: null, retryable: !isPermanent(upstream.status) };

  if (upstream.status === 206) {
    try {
      return { size: checkContentRange(upstream.headers.get("content-range"), { start: 0, end: 0 }) };
    } catch (error) {
      if (error instanceof RangeMismatchError) return { size: null, retryable: false };
      throw error;
    }
  }

  const length = byteCount(upstream.headers.get("content-length"));
  return length === null ? { size: null, retryable: false } : { size: length };
}
