// @ts-check

/** Maximum keepalive body budget; oversized writes omit the flag. */
export const KEEPALIVE_BODY_BUDGET_BYTES = 60_000;
/** Default deadline for JSON polls and watches; callers can override it. */
export const DEFAULT_JSON_TIMEOUT_MS = 10_000;

/**
 * @typedef {{ status: number, value?: any, notFound?: boolean, message?: string }} JsonAnswer
 */

/**
 * Fetch with an optional deadline. The caller's signal and the deadline share one abort signal,
 * so cancellation reaches the browser even when the caller supplied its own signal.
 *
 * A timeout resolves to null rather than leaving a fake or non-compliant fetch pending forever;
 * a real fetch is aborted at the same time. The response is not read after the deadline wins.
 *
 * @param {(url: string, init?: RequestInit) => Promise<Response>} fetchImpl
 * @param {string} url
 * @param {RequestInit} [init]
 * @param {number} [timeoutMs]
 * @returns {Promise<Response | null>}
 */
export async function fetchWithTimeout(fetchImpl, url, init = {}, timeoutMs = 0) {
  if (!timeoutMs) return fetchImpl(url, init);
  if (init.signal?.aborted) return null;

  const callerSignal = init.signal;
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = callerSignal ? AbortSignal.any([callerSignal, timeout]) : timeout;
  if (signal.aborted) return null;

  /** @type {(() => void) | undefined} */
  let onAbort;
  const expired = new Promise((resolve) => {
    onAbort = () => resolve(null);
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });

  try {
    return await Promise.race([fetchImpl(url, { ...init, signal }), expired]);
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

/**
 * Fetch JSON, distinguishing JSON, errors, 404, and network failure.
 *
 * @param {(url: string, init?: RequestInit) => Promise<Response>} fetchImpl
 * @param {string} url
 * @param {RequestInit} [init]
 * @param {{ timeoutMs?: number }} [options]
 * @returns {Promise<JsonAnswer | null>}
 */
export async function requestJson(fetchImpl, url, init, { timeoutMs = 0 } = {}) {
  let response;
  try {
    response = await fetchWithTimeout(fetchImpl, url, init, timeoutMs);
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") return null;
    return null;
  }
  if (!response) return null;

  if (response.status === 404) return { status: 404, notFound: true };

  const text = await response.text().catch(() => null);
  if (text === null) return null;
  if (!response.ok) return { status: response.status, message: text || `HTTP ${response.status}` };

  try {
    return { status: response.status, value: text ? JSON.parse(text) : {} };
  } catch {
    return { status: response.status, message: text || "The server did not answer with JSON." };
  }
}
