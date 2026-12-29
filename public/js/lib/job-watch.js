// @ts-check

import { DEFAULT_JSON_TIMEOUT_MS, requestJson } from "./http.js";

/** How often an idle page asks whether a save has started. */
export const WATCH_INTERVAL_MS = 5_000;

/**
 * The timer pair, injectable so a test can drive the loop from a fake clock.
 *
 * @typedef {{ set: (fn: () => void, ms: number) => number, clear: (handle: number | null) => void }} Timer
 */

/**
 * Watches for a running save and calls `onLook()` when one is found. `isIdle` is checked when each
 * answer arrives, so a busy page does not attach a second batch; busy ticks are simply retried later.
 *
 * @param {{
 *   path?: string,
 *   isIdle?: () => boolean,
 *   onLook?: () => void | Promise<void>,
 *   fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>,
 *   requestTimeoutMs?: number,
 *   timer?: Timer,
 *   intervalMs?: number,
 * }} [options]
 * @returns {{ stop: () => void, refresh: () => void }}
 */
export function watchServerJobs({
  path = "/download",
  isIdle = () => true,
  onLook = () => {},
  fetchImpl = (/** @type {string} */ url, /** @type {RequestInit | undefined} */ init) => fetch(url, init),
  requestTimeoutMs = DEFAULT_JSON_TIMEOUT_MS,
  timer = { set: (/** @type {() => void} */ fn, /** @type {number} */ ms) => /** @type {number} */ (/** @type {unknown} */ (setTimeout(fn, ms))), clear: (/** @type {number | null} */ handle) => { if (handle !== null) clearTimeout(handle); } },
  intervalMs = WATCH_INTERVAL_MS,
} = {}) {
  let stopped = false;
  /** @type {number | null} */
  let handle = null;
  let busy = false;

  async function ask() {
    if (stopped || busy) return;
    busy = true;
    const answer = await requestJson(fetchImpl, path, undefined, { timeoutMs: requestTimeoutMs });
    busy = false;
    if (stopped) return;

    if (answer && !answer.notFound && !answer.message && answer.value?.running && isIdle()) {
      Promise.resolve()
        .then(onLook)
        .catch(() => {});
    }
    handle = timer.set(ask, intervalMs);
  }

  /** Asks now rather than whenever the timer next fires — see `createJobPoll`'s `refresh`. */
  const refresh = () => {
    if (stopped || busy) return;
    timer.clear(handle);
    handle = timer.set(ask, 0);
  };

  ask();

  return { stop: () => ((stopped = true), timer.clear(handle)), refresh };
}
