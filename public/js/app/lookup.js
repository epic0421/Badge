// @ts-check
// Starting and watching the server's pasted-link lookup, from the page.
//
// Scraping a paste of clip links costs a Medal request per link, so a big paste takes minutes. It
// used to happen inside the page: `POST /metadata` streamed records back and the page drew them,
// which meant the lookup died with the tab and a reload paid for the same clips again. It now runs on
// the server (see ../../../src/jobs/lookup-jobs.js) and this module is only the asking and the
// watching of it — the same arrangement the save, the profile read and the link walk already have.
//
// Unlike those three, a lookup *adds clips*. The job writes them into the stored grid itself, so the
// page's copy of them is a repaint rather than a record — which is why the caller adopts the cards
// straight from the snapshot instead of sending them back to the server as an add.
//
// Everything is injectable (`fetchImpl`, `timer`) because the interesting failures are timing
// failures — a cancel clicked a beat before the job id arrives, a poll that answers after the tab has
// moved on — and a test that waits for a real timer isn't a test anyone runs.

import { requestJson } from "../lib/http.js";
import { createJobPoll } from "../lib/job-poll.js";

/**
 * Follows one lookup, from whichever side of it the caller is on.
 *
 * Both entry points below build one of these. The shape is the one the save, the scrape and the link
 * walk use: a `ready` promise that says what the page is now doing, a `promise` for its end,
 * snapshots as they land, and a `cancel()` that works even when clicked before there's a job id.
 *
 * @param {{
 *   onSnapshot?: (snapshot: any) => void,
 *   fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>,
 *   timer?: any,
 *   intervalMs?: number,
 *   maxFailures?: number,
 * }} [options]
 */
function createLookupView({
  onSnapshot = () => {},
  fetchImpl = (/** @type {string} */ url, /** @type {RequestInit | undefined} */ init) => fetch(url, init),
  timer,
  intervalMs,
  maxFailures,
} = {}) {
  /** @type {(value: any) => void} */
  let settleReady = () => {};
  /** @type {(value: any) => void} */
  let settlePromise = () => {};
  let settled = false;
  const ready = new Promise((resolve) => (settleReady = resolve));
  const promise = new Promise((resolve) => (settlePromise = resolve));

  /** Settles `ready` — once, with the first real answer. */
  const attach = (/** @type {{ status: string, job?: string, running?: boolean, joined?: boolean, message?: string }} */ outcome) => {
    if (settled) return;
    settled = true;
    settleReady(outcome);
  };

  /**
   * Ends the view without ever following a lookup: the server refused, or had nothing to do.
   *
   * Both promises have to settle. The caller reads `ready` to decide whether it owns anything, and
   * awaits `promise` to put the page's flags back — settle one and not the other and the page is left
   * holding a fetch that will never end.
   */
  const over = (/** @type {string} */ status, /** @type {string} */ message = "") => {
    attach({ status, running: false, ...(message ? { message } : {}) });
    finish(status);
  };

  /** @type {ReturnType<typeof createJobPoll> | null} */
  let poll = null;
  /** A cancel clicked before the job id existed; honoured the moment it does. */
  let cancelRequested = false;
  /** True once the page has stopped caring, so a late answer is discarded rather than drawn. */
  let abandoned = false;
  /** The job id, as soon as anything names it. */
  let jobId = "";
  /** How many answers the page has applied, sent back as `?seen=` so the server skips them. */
  let seenCount = 0;
  /** The most recent answer, which is what the lookup's end reports. */
  let last = null;

  /**
   * Hands a snapshot to the page and records how far the lookup had got.
   *
   * `done` is the job's own count of the answers it has, so echoing it back is both the simplest and
   * the self-correcting choice: the next poll is handed exactly the answers that landed since, and a
   * poll that was dropped or never sent costs nothing, because the next snapshot restates the number.
   */
  function accept(snapshot) {
    if (abandoned) return;
    last = snapshot;
    if (Number.isInteger(snapshot?.done)) seenCount = snapshot.done;
    onSnapshot(snapshot);
  }

  /** Ends the watch and reports the lookup's last answer. */
  function finish(outcome) {
    poll?.stop();
    poll = null;
    settlePromise({ status: outcome, ...lastish() });
  }

  /** The counts a caller reports to the user, read off whatever the last answer carried.
   *
   * `cancelled` comes from the job's own `state` rather than from how the watch ended: a cancelled
   * lookup ends its poll exactly like a completed one (the snapshot says `running: false`), so the
   * only thing that tells them apart is the reason the job recorded for itself. Without it a page
   * that stopped a paste reports "Added 40 clips to your collection" over a lookup the user just
   * asked it to stop.
   */
  function lastish() {
    return {
      total: Number(last?.total) || 0,
      done: Number(last?.done) || 0,
      added: Number(last?.added) || 0,
      failed: Number(last?.failed) || 0,
      dropped: Number(last?.dropped) || 0,
      cancelled: last?.state === "cancelled",
      // Which limit ended the lookup — "count" or "time" — or "" when it simply finished.
      stopped: typeof last?.stopped === "string" ? last.stopped : "",
    };
  }

  /** Starts the poll that follows the lookup, once there's a snapshot to follow on from. */
  function watch() {
    if (abandoned || poll) return;
    poll = createJobPoll({
      path: "/lookup",
      job: jobId,
      seen: () => seenCount,
      onSnapshot: accept,
      fetchImpl,
      ...(timer ? { timer } : {}),
      ...(intervalMs !== undefined ? { intervalMs } : {}),
      ...(maxFailures !== undefined ? { maxFailures } : {}),
      // The caller already holds a snapshot — the POST that started the lookup or the GET that found
      // it — so asking again immediately would be the same answer twice.
      startNow: false,
      onEnd: (end) => {
        // `gone` and `lost` are the poll giving up on the lookup, not the lookup ending: the job is on
        // the server's clock and is probably fine. The page stops drawing it either way.
        finish(end.status === "finished" ? "finished" : end.status);
      },
    });
    // A cancel that arrived before the id did is still a cancel.
    if (cancelRequested) sendCancel();
  }

  /**
   * Tells the server to stop, then asks for the snapshot that says it did.
   *
   * The refresh isn't decoration: the page's Cancel button is showing "Stopping…" until a snapshot
   * comes back that says otherwise, and the next scheduled poll could be a full interval away.
   */
  function sendCancel() {
    if (!jobId) return;
    void requestJson(fetchImpl, `/lookup?job=${encodeURIComponent(jobId)}`, { method: "DELETE" });
    poll?.refresh();
  }

  /**
   * Applies the first snapshot: what the page is now doing, and whether there's anything to watch.
   *
   * @param {{ status: string, joined?: boolean }} attachInfo
   * @param {any} snapshot
   */
  function follow(attachInfo, snapshot) {
    if (abandoned) return;
    if (snapshot?.job) jobId = snapshot.job;
    attach({ ...attachInfo, job: jobId, running: snapshot?.running !== false });
    accept(snapshot);
    if (snapshot?.running === false) return finish("finished");
    watch();
  }

  return {
    ready,
    promise,
    /** Ends the view with no lookup to follow — see `over`. */
    over,
    /** Applies the first snapshot and starts following the lookup it came from — see `follow`. */
    follow,
    /**
     * The job id, once known. The page records this the instant it resolves, so it can claim
     * ownership of the lookup before the first snapshot arrives.
     */
    jobId: () => jobId,
    /**
     * Asks the server to stop the lookup.
     *
     * Clicked before the start request has come back, there's no id to name yet — so the click is
     * remembered and sent as soon as there is. Dropping it instead leaves the lookup running, the
     * button stuck on "Stopping…", and a page that looks like it's still working when the user has
     * asked it not to.
     */
    cancel() {
      cancelRequested = true;
      sendCancel();
    },
    /**
     * Stops watching without touching the lookup.
     *
     * A page that has been cleared, or is showing a different grid, must stop drawing a lookup it no
     * longer owns — but the lookup itself keeps going, because its clips are landing in the stored
     * grid whether or not this tab is looking.
     */
    abandon() {
      abandoned = true;
      poll?.stop();
      poll = null;
      settlePromise({ status: "detached", ...lastish() });
    },
  };
}

/**
 * Starts a lookup of `links`, and follows it.
 *
 * Resolves `ready` with `{ status: "attached", job, running, joined }` as soon as the server has
 * answered — including when it answers "there was nothing to do" — so the caller can claim ownership
 * and release the button without waiting for the lookup.
 *
 * @param {string[]} links
 * @param {{
 *   onSnapshot?: (snapshot: any) => void,
 *   fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>,
 *   timer?: any,
 *   intervalMs?: number,
 *   maxFailures?: number,
 * }} [options]
 */
export function startLookup(links, { onSnapshot, fetchImpl, timer, intervalMs, maxFailures } = {}) {
  const view = createLookupView({ onSnapshot, fetchImpl, timer, intervalMs, maxFailures });
  const doFetch = fetchImpl ?? ((url, init) => /** @type {Promise<Response>} */ (fetch(url, init)));

  void (async () => {
    const answer = await requestJson(doFetch, "/lookup", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ links }),
    });
    if (!answer) return view.over("error", "The server didn't answer.");
    if (answer.message) return view.over("error", answer.message);
    // `idle` is a real answer, not a failure — the server has no lookup because there was nothing to
    // do — and it's reported as attached-but-not-running so the caller can release the button rather
    // than treat it as an error.
    if (!answer.value || answer.value.idle) return view.over("attached");
    view.follow({ status: "attached", joined: answer.value.joined }, answer.value);
  })();

  return view;
}

/**
 * Follows a lookup this page did not start, or one it started before it reloaded.
 *
 * `job` is the id this tab claimed. With one, the page asks for *that* lookup — and if it has been
 * forgotten, gets a `404`, which is idle: those clips are already looked up or already abandoned, and
 * adopting whichever lookup happens to be running would paint somebody else's progress over them.
 * Without an id the page asks blind, which is the documented way to browse whatever is running.
 *
 * @param {{
 *   job?: string,
 *   onSnapshot?: (snapshot: any) => void,
 *   fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>,
 *   timer?: any,
 *   intervalMs?: number,
 *   maxFailures?: number,
 * }} [options]
 */
export function watchRunningLookup({ job = "", onSnapshot, fetchImpl, timer, intervalMs, maxFailures } = {}) {
  const view = createLookupView({ onSnapshot, fetchImpl, timer, intervalMs, maxFailures });
  const doFetch = fetchImpl ?? ((url, init) => /** @type {Promise<Response>} */ (fetch(url, init)));

  void (async () => {
    const answer = await requestJson(doFetch, `/lookup${job ? `?job=${encodeURIComponent(job)}` : ""}`);
    if (!answer) return view.over("error", "The server didn't answer.");
    if (answer.message) return view.over("error", answer.message);
    const snapshot = answer.value;
    if (!snapshot || snapshot.idle) return view.over("attached");
    // A lookup that finished between this tab closing and coming back goes through `follow` like any
    // other, rather than being reported as "nothing running": `follow` says so just as plainly, and it
    // carries the counts and the clips, which is the only way this page can still draw what the lookup
    // found while it was away.
    view.follow({ status: "attached" }, snapshot);
  })();

  return view;
}
