// @ts-check
// Asks the server, on a timer, whether there's a save this page should start watching.
//
// A page can find out about a save on its own — `GET /download` answers "what's running?" — but only
// at a moment it chooses. That's fine for a page that's loading, and useless for one that's already
// open and idle: nothing about its own state changes when another tab starts a batch, so it has no
// moment to choose. So it asks on a timer.
//
// Polling rather than being told is a deliberate choice, and the reason is Firefox. A long-lived
// request from a *backgrounded* tab is delayed by seconds there (measured 3s, 6.6s, 20s, against
// 1–2ms in the foreground), so a push channel that several tabs share only ever reaches the
// foregrounded ones. A short poll from a background tab is served in a couple of milliseconds, and a
// poll that happens to be delayed costs nothing because the next answer is complete on its own. See
// ../lib/job-poll.js.
//
// The interval is deliberately slow. This is the question a page asks while it has nothing else to
// do, and a save that started in another tab becoming visible a couple of seconds late is not worth
// a fast loop. Once a save is found, the watching itself is fast — that's `createJobPoll`, which
// runs at its own interval for as long as the batch does.

import { requestJson } from "./http.js";

/** How often an idle page asks whether a save has started. */
export const WATCH_INTERVAL_MS = 5_000;

/**
 * The timer pair, injectable so a test can drive the loop from a fake clock.
 *
 * @typedef {{ set: (fn: () => void, ms: number) => number, clear: (handle: number | null) => void }} Timer
 */

/**
 * Starts watching, and calls `onLook()` whenever the server says a save is running.
 *
 * `isIdle` is asked at the moment an answer arrives, not at construction: whether the page may go
 * looking is a question about what it's doing right then. A page mid-save or mid-fetch owns the
 * progress bar and the page lock, and attaching a second batch would have them fight over both. A
 * tick that arrives while the page is busy doesn't need to be remembered — the next tick asks again,
 * so there's no retry budget to get wrong.
 *
 * @param {{
 *   path?: string,
 *   isIdle?: () => boolean,
 *   onLook?: () => void | Promise<void>,
 *   fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>,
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
    const answer = await requestJson(fetchImpl, path);
    busy = false;
    if (stopped) return;

    // `running` is the whole question, so it's read straight off this answer rather than by making
    // a second request to ask it again. A page that's idle and told nothing is running does nothing
    // until the next tick; one that's told something *is* goes and attaches to it.
    //
    // `idle` is the server's ordinary empty answer to "is anything running?", and no answer at all
    // means the server is unreachable — neither is a save to go and look at, and neither is worth a
    // message. The next tick asks again either way.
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
