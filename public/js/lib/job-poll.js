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
 * `path` names the job by id when one is known, or is bare to ask about whichever job of that kind
 * is running. `seen` is optional and only meaningful for a job that streams a growing list: it's
 * asked for before each request, and whatever it returns is sent as `?seen=`, which is how the
 * server knows to send only the part the caller hasn't got.
 *
 * `onEnd(outcome)` is called once, when the job is over, and `stop()` is what ends the watch without
 * touching the job. A `404` ends it too: that's the documented answer to "how is that job doing?"
 * when the server has forgotten it, and waiting for one that will never come back is how a page ends
 * up stuck on a progress bar that can't move.
 *
 * A failed request is not the end of anything. The job is on the server's clock and is probably
 * fine; the page simply couldn't reach it, so it tries again on the next tick — up to `maxFailures`
 * times running, after which the watch ends `lost`. Bounded, because a page locked around a job it
 * can no longer ask about is a page whose Cancel button has stopped working, and the server being
 * down for good is the one case where "keep trying" is the wrong answer.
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
