// @ts-check
// Starting and watching the server's size pass, from the page.
//
// A clip's file size costs a range request against Medal's CDN, and a collection of a few hundred
// un-sized clips costs a few hundred of them. That used to happen inside the page: a pump pulled 150
// clips at a time, POSTed them to `/sizes`, and drew each answer as it streamed back — so a reload
// threw away every request already paid for and started the queue again from the top.
//
// The pass now runs on the server (see ../../../src/jobs/size-jobs.js) and this module is only the
// asking and the watching of it. The job writes each size into the stored grid itself, so what the
// page does with an answer is repaint a card it is already holding — and a page that never asks again
// still gets the sizes on its next load, because they're in the grid.
//
// There's no cancel here. A size pass is not something the user asked for by name, it costs the CDN
// small requests rather than Medal pages, and "Clear queue" stops it on the server. So the only
// thing a caller can do is stop watching (`abandon`), which leaves the pass running.
//
// Everything is injectable (`fetchImpl`, `timer`) because the interesting failures are timing
// failures, and a test that waits for a real timer isn't a test anyone runs.

import { requestJson } from "../lib/http.js";
import { createJobPoll } from "../lib/job-poll.js";

/**
 * Asks for a size pass and follows it.
 *
 * `links` narrows the pass to those clips — that's how the page asks about a handful whose links just
 * landed. Leave it out and the pass covers every clip the grid holds that still owes a size, which is
 * what a reload wants. Either way the server dedupes against the pass already running, so asking twice
 * is free and asking again after a reload costs nothing.
 *
 * Returns `{ promise, abandon, jobId }`. `promise` resolves when the page stops being able to follow
 * the pass — because it ended, or because `abandon()` was called — and `abandon()` never stops the
 * pass itself.
 *
 * @param {{
 *   links?: string[] | null,
 *   onSnapshot?: (snapshot: any) => void,
 *   fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>,
 *   timer?: any,
 *   intervalMs?: number,
 *   maxFailures?: number,
 * }} [options]
 */
export function startSizePass({
  links = null,
  onSnapshot = () => {},
  fetchImpl = (/** @type {string} */ url, /** @type {RequestInit | undefined} */ init) => fetch(url, init),
  timer,
  intervalMs,
  maxFailures,
} = {}) {
  /** @type {(value: any) => void} */
  let settle = () => {};
  const promise = new Promise((resolve) => (settle = resolve));

  /** @type {ReturnType<typeof createJobPoll> | null} */
  let poll = null;
  /** True once the page has stopped caring, so a late answer is discarded rather than drawn. */
  let abandoned = false;
  /** The job id, as soon as anything names it. */
  let jobId = "";
  /** How many answers the page has applied, sent back as `?seen=` so the server skips them. */
  let seenCount = 0;
  /** The most recent answer, which is what the pass's end reports. */
  let last = null;

  /** Hands a snapshot to the page and records how far the pass had got. */
  function accept(snapshot) {
    if (abandoned) return;
    last = snapshot;
    if (Number.isInteger(snapshot?.done)) seenCount = snapshot.done;
    onSnapshot(snapshot);
  }

  /** The counts a caller reports to the user, read off whatever the last answer carried. */
  function lastish() {
    return {
      total: Number(last?.total) || 0,
      done: Number(last?.done) || 0,
      stopped: typeof last?.stopped === "string" ? last.stopped : "",
    };
  }

  function finish(outcome) {
    poll?.stop();
    poll = null;
    settle({ status: outcome, ...lastish() });
  }

  /** Starts the poll that follows the pass, once there's a snapshot to follow on from. */
  function watch() {
    if (abandoned || poll) return;
    poll = createJobPoll({
      path: "/sizes",
      job: jobId,
      seen: () => seenCount,
      onSnapshot: accept,
      fetchImpl,
      ...(timer ? { timer } : {}),
      ...(intervalMs !== undefined ? { intervalMs } : {}),
      ...(maxFailures !== undefined ? { maxFailures } : {}),
      // The caller already holds a snapshot — the POST that started the pass — so asking again
      // immediately would be the same answer twice.
      startNow: false,
      onEnd: (end) => finish(end.status === "finished" ? "finished" : end.status),
    });
  }

  // ---- Appends, batched --------------------------------------------------
  //
  // A link walk settles a profile's disguised clips in one go — 29 of them on the profile this was
  // measured on — and each answer used to ask for its own clip's size, which is 29 POSTs in the
  // same tick to say what one POST could. So an append only records what's owed and schedules one
  // request for the end of the turn; everything the page learns about in the meantime rides along.
  //
  // A microtask rather than a timer: the answers all arrive inside one `onSnapshot`, so the batch
  // is already complete by the time the turn ends, and waiting on a timer would only delay a clip
  // whose size the CDN can answer in tens of milliseconds.

  /** Links named since the last flush. */
  const pending = new Set();
  /** True when a caller has asked for the whole grid to be re-scanned, which supersedes any list. */
  let rescan = false;
  /** The flush already scheduled, so a hundred appends share it. */
  let flushing = null;

  async function sendPending() {
    const links = [...pending];
    const whole = rescan;
    pending.clear();
    rescan = false;
    flushing = null;
    if (abandoned || (!links.length && !whole)) return;

    const answer = await requestJson(fetchImpl, "/sizes", {
      method: "POST",
      headers: { "content-type": "application/json" },
      // An empty body means "whatever the grid owes", which is a superset of any list the page
      // could name — so once a re-scan is owed, the list isn't sent.
      body: JSON.stringify(whole || !links.length ? {} : { links }),
    });
    const snapshot = answer?.value;
    // A different id means the pass this page follows has been forgotten and another one started in
    // its place. That watch is somebody else's to follow; this page's clips are in it all the same.
    if (!snapshot || (jobId && snapshot.job !== jobId)) return;
    accept(snapshot);
  }

  /**
   * Queues `links` (or, with `null`, a re-scan of the grid) for the next flush, and resolves once
   * that flush has been answered.
   */
  function append(links) {
    if (abandoned) return Promise.resolve();
    if (links === null) rescan = true;
    else for (const link of links ?? []) pending.add(link);
    // Assigned before the microtask runs, so every append in the same turn joins this one.
    flushing ??= Promise.resolve().then(sendPending);
    return flushing;
  }

  /** Applies the first snapshot: whether there's anything to watch, and what it has already found. */
  function follow(snapshot) {
    if (abandoned) return;
    if (snapshot?.job) jobId = snapshot.job;
    accept(snapshot);
    if (snapshot?.running === false) return finish("finished");
    watch();
  }

  void (async () => {
    const answer = await requestJson(fetchImpl, "/sizes", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(links && links.length ? { links } : {}),
    });
    // A pass that was refused, or that found nothing owed, is an ordinary outcome rather than a
    // failure: the page asked for sizes and the server said there weren't any. Nothing is drawn and
    // nothing is said, because a size pass is never something the user pressed.
    if (!answer || answer.message || !answer.value || answer.value.idle) return finish("idle");
    follow(answer.value);
  })();

  return {
    promise,
    /** The job id, once known. */
    jobId: () => jobId,
    /**
     * Adds `links` to the pass this page is following, or asks for the whole grid to be re-scanned
     * when called with `null`.
     *
     * A clip whose link lands while a pass is running needs measuring, but not a second pass over
     * the clips the first one is already probing. The server appends the ones it hasn't queued and
     * answers with the same job, so this is one small request that paints whatever it happened to
     * measure — and one request however many clips land, because they're batched (see above).
     */
    append,
    /**
     * Stops watching, leaving the pass running.
     *
     * A page that has been cleared, or is showing a different grid, must stop drawing a pass it no
     * longer owns — but the pass itself keeps going, because its sizes are landing in the stored grid
     * whether or not this tab is looking.
     */
    abandon() {
      abandoned = true;
      poll?.stop();
      poll = null;
      settle({ status: "detached", ...lastish() });
    },
  };
}
