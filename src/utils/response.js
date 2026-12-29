// @ts-check

/**
 * Cancel a response body, ignoring cleanup failures.
 *
 * When a signal is supplied, cancellation of the caller also ends the wait. This matters for
 * redirect/error bodies whose `cancel()` implementation can remain pending; the caller must not hold
 * a CDN slot or a job open forever while cleaning up an abandoned response.
 *
 * @param {Response | null | undefined} response
 * @param {{ signal?: AbortSignal | null }} [options]
 * @returns {Promise<void>}
 */
export async function drainBody(response, { signal } = {}) {
  try {
    const cancelled = Promise.resolve()
      .then(() => response?.body?.cancel())
      .catch(() => {});
    if (!signal) return cancelled;
    if (signal.aborted) return;

    let onAbort = () => {};
    const aborted = new Promise((/** @type {(value: void) => void} */ resolve) => {
      onAbort = () => resolve();
      signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      await Promise.race([cancelled, aborted]);
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  } catch {
  }
}
