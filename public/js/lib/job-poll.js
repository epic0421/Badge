// @ts-check

import { DEFAULT_JSON_TIMEOUT_MS, requestJson } from "./http.js";

/**
 * How often a watching page asks.
 *
 * Long enough that a hundred tabs is still a trickle of small requests, short enough that a bar
 * moving once every second and a half reads as live rather than as a page that has stalled. A tab
 * that comes back to the foreground polls immediately, so this is the wait a *background* tab pays.
 */
export const POLL_INTERVAL_MS = 1_500;

/**
 * How many polls in a row may go unanswered before the page gives up on the job.
 *
 * Eight, so a server that's mid-restart (a container coming back takes a couple of seconds) is
 * ridden out, while a server that's gone for good frees the page in under fifteen seconds rather
 * than leaving it watching a bar that can never move.
 */
export const MAX_FAILURES = 8;

/**
 * Polls a job path, optionally using `seen` to request only new snapshots. `onEnd` runs once;
 * `stop()` detaches without cancelling the server job, and a 404 ends the watch. Failed requests
 * retry up to `maxFailures` before reporting `lost`.
 *
 * @typedef {{ set: (fn: () => void, ms: number) => number, clear: (handle: number | null) => void }} Timer
 */

/**
 * Starts polling `path` and calls `onSnapshot(snapshot)` for every answer.
 *
 * @param {{
 *   path?: string,
 *   job?: string,
 *   seen?: () => number,
 *   onSnapshot?: (snapshot: any) => void,
 *   onEnd?: (outcome: { status: string, snapshot?: any }) => void,
 *   fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>,
 *   timer?: Timer,
 *   intervalMs?: number,
 *   maxFailures?: number,
 *   requestTimeoutMs?: number,
 *   startNow?: boolean,
 * }} [options]
 */
export function createJobPoll({
  path = "/download",
  job = "",
  seen,
  onSnapshot = () => {},
  onEnd = () => {},
  fetchImpl = (/** @type {string} */ url, /** @type {RequestInit | undefined} */ init) => fetch(url, init),
  timer = { set: (/** @type {() => void} */ fn, /** @type {number} */ ms) => /** @type {number} */ (/** @type {unknown} */ (setTimeout(fn, ms))), clear: (/** @type {number | null} */ handle) => { if (handle !== null) clearTimeout(handle); } },
  intervalMs = POLL_INTERVAL_MS,
  maxFailures = MAX_FAILURES,
  requestTimeoutMs = DEFAULT_JSON_TIMEOUT_MS,
  /**
   * Whether to ask immediately or wait one interval first.
   *
   * A caller that already holds a fresh snapshot — the `POST` that started the job, or the `GET`
   * that found it — would otherwise get the same answer twice back to back.
   */
  startNow = true,
} = {}) {
  let id = job;
  let stopped = false;
  let ended = false;
  /** @type {number | null} */
  let handle = null;
  /** True while a request is in flight, so a slow answer can't overlap with the next one. */
  let busy = false;
  /** Requests that got no answer, counted since the last one that did. */
  let failures = 0;

  const url = () => {
    const params = new URLSearchParams();
    if (id) params.set("job", id);
    const already = seen?.() ?? 0;
    if (Number.isInteger(already) && already > 0) params.set("seen", String(already));
    const query = params.toString();
    return `${path}${query ? `?${query}` : ""}`;
  };

  /** @param {{ status: string, snapshot?: any }} outcome */
  const finish = (outcome) => {
    if (ended) return;
    ended = true;
    timer.clear(handle);
    handle = null;
    onEnd(outcome);
  };

  async function ask() {
    if (stopped || busy) return;
    busy = true;
    const answer = await requestJson(fetchImpl, url(), undefined, { timeoutMs: requestTimeoutMs });
    busy = false;
    if (stopped) return;

    if (answer?.notFound) return finish({ status: "gone" });
    const snapshot = answer?.value;
    if (snapshot) {
      failures = 0;
      if (snapshot.job) id = snapshot.job;
      onSnapshot(snapshot);
      if (snapshot.running === false) return finish({ status: "finished", snapshot });
    } else if (++failures >= maxFailures) {
      return finish({ status: "lost" });
    }
    if (ended) return;
    handle = timer.set(ask, intervalMs);
  }

  /**
   * Polls now, rather than whenever the timer next gets round to it.
   *
   * A tab that has been in the background has been throttled — Firefox clamps a background timer to
   * a second, and to a minute once it's been hidden long enough. Bringing it to the front is the
   * moment the user actually wants to see where the job got to, so it asks straight away instead of
   * leaving the bar on whatever it read several minutes ago.
   */
  const refresh = () => {
    if (stopped || ended || busy) return;
    timer.clear(handle);
    handle = timer.set(ask, 0);
  };

  if (startNow) ask();
  else handle = timer.set(ask, intervalMs);

  return {
    /** The job id as currently known — the one asked for, or the one the first snapshot named. */
    jobId: () => id,
    refresh,
    stop() {
      stopped = true;
      timer.clear(handle);
      handle = null;
    },
  };
}
