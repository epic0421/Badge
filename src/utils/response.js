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

/**
 * Yields response body chunks with per-chunk idle and abort handling.
 *
 * `cancelOnExit` controls normal-completion cleanup; errors and early exits always cancel the reader.
 *
 * @param {Response} response
 * @param {{ signal?: AbortSignal | null, idleTimeoutMs?: number, stallMessage?: string, cancelOnExit?: boolean }} [options]
 * @returns {AsyncGenerator<Uint8Array>}
 */
export async function* readBodyChunks(response, { signal, idleTimeoutMs = 30_000, stallMessage = "CDN stalled", cancelOnExit = true } = {}) {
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
  let completed = false;

  try {
    for (;;) {
      let timer;
      const idle = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(stallMessage)), idleTimeoutMs);
      });
      let result;
      try {
        result = await Promise.race([reader.read(), idle, aborted]);
      } finally {
        clearTimeout(timer);
      }
      const { done, value } = result;
      if (done) {
        completed = true;
        break;
      }
      yield value;
    }
  } finally {
    if (!completed || cancelOnExit) await reader.cancel().catch(() => {});
    if (signal && onAbort) signal.removeEventListener("abort", onAbort);
  }
}
