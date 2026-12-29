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

export const MAX_MEDAL_BODY_BYTES = 8 * 1024 * 1024;

/**
 * Read a Medal HTML/JSON response without allowing an upstream response to grow memory without
 * bound. The stream is checked as it arrives, so a false or missing Content-Length is not trusted.
 *
 * @param {Response} response
 * @param {{ maxBytes?: number }} [options]
 * @returns {Promise<string>}
 */
export async function readMedalBody(response, { maxBytes = MAX_MEDAL_BODY_BYTES } = {}) {
  const rawLength = response.headers.get("content-length");
  if (rawLength !== null && /^\d+$/.test(rawLength.trim())) {
    const length = Number(rawLength);
    if (Number.isSafeInteger(length) && length > maxBytes) {
      await drainBody(response, { signal: AbortSignal.timeout(1_000) });
      throw new Error("Medal response was too large");
    }
  }

  /** @type {Uint8Array[]} */
  const chunks = [];
  let received = 0;
  for await (const chunk of readBodyChunks(response)) {
    received += chunk.length;
    if (received > maxBytes) throw new Error("Medal response was too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * @param {Response} response
 * @param {{ maxBytes?: number }} [options]
 * @returns {Promise<any>}
 */
export async function readMedalJson(response, options) {
  return JSON.parse(await readMedalBody(response, options));
}

/** Cancel a reader without letting a broken upstream cancel promise hang cleanup. */
/** @param {{ cancel: () => Promise<void> }} reader */
async function cancelReader(reader) {
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(resolve, 1_000);
    timer.unref?.();
  });
  try {
    await Promise.race([Promise.resolve().then(() => reader.cancel()).catch(() => {}), timeout]);
  } finally {
    clearTimeout(timer);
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
    if (!completed || cancelOnExit) await cancelReader(reader);
    if (signal && onAbort) signal.removeEventListener("abort", onAbort);
  }
}
