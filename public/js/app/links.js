// @ts-check
// Starting and watching the server's link walk, from the page.
//
// A disguised clip's real file costs a whole clip page to obtain, and that page has to be fetched
// from a machine that isn't the browser's. It used to be the browser's job: the page streamed urls
// from `POST /resolve` for as long as the tab stayed open, which meant the walk died with the tab and
// a second tab either paid for the same clip pages again or sat still. The walk now runs on the
// server (see ../../../src/jobs/link-jobs.js) and this module is only the asking and the viewing of
// it — the same arrangement the save and the profile read already have.
//
// Which leaves one thing the server cannot do: tell a card that Medal *refused* it. A refusal is a
// verdict about a clip, not a url, and the only place verdicts live is the grid the page owns and
// pushes. So the caller still applies each answer to its own clip objects — a url onto the card,
// `linkFailed` for a refusal — and the grid push that follows is what persists the verdicts. The urls
// themselves don't need the page at all: the job stamps them into the stored grid as they land.
//
// Everything is injectable (`fetchImpl`, `timer`) because the interesting failures are timing
// failures — a cancel clicked a beat before the job id arrives, a poll that answers after the tab has
// moved on — and a test that waits for a real timer isn't a test anyone runs.

import { requestJson } from "../lib/http.js";
import { createJobPoll } from "../lib/job-poll.js";

/**
 * Follows one link walk, from whichever side of it the caller is on.
 *
 * Both entry points below build one of these. The shape is the one the save and the scrape use: a
 * `ready` promise that says what the page is now doing, a `promise` for its end, snapshots as they
 * land, and a `cancel()` that works even when clicked before there's a job id to cancel.
 *
 * @param {{
 *   onSnapshot?: (snapshot: any) => void,
 *   fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>,
 *   timer?: any,
 *   intervalMs?: number,
 *   maxFailures?: number,
 * }} [options]
 */
function createLinkView({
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
  const attach = (
    /** @type {{ status: string, job?: string, running?: boolean, joined?: boolean, message?: string }} */ outcome,
  ) => {
    if (settled) return;
    settled = true;
    settleReady(outcome);
  };

  /**
   * Ends the view without ever following a walk: the server refused, or had nothing to do.
   *
   * Both promises have to settle. The caller reads `ready` to decide whether it owns anything, and
   * awaits `promise` to put the page's flags back — settle one and not the other and the size pump
   * is left holding a batch open for a walk that will never land.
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
  /** The most recent answer, which is what the walk's end reports. */
  let last = null;

  /**
   * Hands a snapshot to the page and records how far the walk had got.
   *
   * `done` is the job's own count of the answers it has, so echoing it back is both the simplest and
   * the self-correcting choice: the next poll is handed exactly the answers that landed since, and a
   * poll that was dropped or never sent costs nothing, because the next snapshot restates the number.
   * Counting the snapshots the page received instead would drift the moment one went missing.
   */
  function accept(snapshot) {
    if (abandoned) return;
    last = snapshot;
    if (Number.isInteger(snapshot?.done)) seenCount = snapshot.done;
    onSnapshot(snapshot);
  }

  /** Ends the watch and reports the walk's last answer. */
  function finish(outcome) {
    poll?.stop();
    poll = null;
    settlePromise({ status: outcome, ...lastish() });
  }

  /**
   * The counts a caller reports to the user, read off whatever the last answer carried.
   *
   * `skipped` — the clips the walk declined to re-ask because the grid already holds a recent refusal
   * — is deliberately absent. Nothing on the page says anything about them: each of those cards already
   * reads "refused, last tried <time>", which is the same sentence with the clip's name on it.
   */
  function lastish() {
    return {
      total: Number(last?.total) || 0,
      done: Number(last?.done) || 0,
      failed: Number(last?.failed) || 0,
      unanswered: Number(last?.unanswered) || 0,
      // Which limit ended the walk — "count" or "time" — or "" when it simply finished. A page that
      // can't tell them apart tells the user the wrong thing about the clips still missing a link.
      stopped: typeof last?.stopped === "string" ? last.stopped : "",
    };
  }

  /** Starts the poll that follows the walk, once there's a snapshot to follow on from. */
  function watch() {
    if (abandoned || poll) return;
    poll = createJobPoll({
      path: "/links",
      job: jobId,
      seen: () => seenCount,
      onSnapshot: accept,
      fetchImpl,
      ...(timer ? { timer } : {}),
      ...(intervalMs !== undefined ? { intervalMs } : {}),
      ...(maxFailures !== undefined ? { maxFailures } : {}),
      // The caller already holds a snapshot — the POST that started the walk or the GET that found
      // it — so asking again immediately would be the same answer twice.
      startNow: false,
      onEnd: (end) => {
        // `gone` and `lost` are the poll giving up on the walk, not the walk ending: the job is on the
        // server's clock and is probably fine. The page stops drawing it either way.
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
    void requestJson(fetchImpl, `/links?job=${encodeURIComponent(jobId)}`, { method: "DELETE" });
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
    /**
     * Ends the view with no walk to follow — see `over`. Used by the two entry points when the
     * server refuses or has nothing running, so a caller never waits on a watch that was never made.
     */
    over,
    /**
     * Applies the first snapshot and starts following the walk it came from — see `follow`. Only the
     * two entry points below call this; a caller uses `ready` and `promise`.
     */
    follow,
    /**
     * The job id, once known. The page records this the instant it resolves, so it can claim
     * ownership of the walk before the first snapshot arrives.
     */
    jobId: () => jobId,
    /**
     * Asks the server to stop the walk.
     *
     * Clicked before the start request has come back, there's no id to name yet — so the click is
     * remembered and sent as soon as there is. Dropping it instead leaves the walk running, the
     * button stuck on "Stopping…", and a page that looks like it's still working when the user has
     * asked it not to.
     */
    cancel() {
      cancelRequested = true;
      sendCancel();
    },
    /**
     * Adds `links` to the walk this view is following.
     *
     * A page that has adopted more clips — a sibling tab's write, a second fetch — needs those clips
     * in the walk, but not a second walk over the clip pages the first one is already paying for. The
     * server appends the ones it hasn't queued and answers with the same job, so this is one small
     * request that paints whatever it happened to resolve.
     */
    async append(links, { force = false } = {}) {
      if (abandoned || !links.length) return;
      const answer = await requestJson(fetchImpl, "/links", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(force ? { links, force: true } : { links }),
      });
      const snapshot = answer?.value;
      // A different id means the walk this view follows has been forgotten and another one started in
      // its place. That watch is somebody else's to follow; this page's clips are in it all the same.
      if (!snapshot || (jobId && snapshot.job !== jobId)) return;
      accept(snapshot);
    },
    /**
     * Stops watching without touching the walk.
     *
     * A page that has been cleared, or is showing a different grid, must stop drawing a walk it no
     * longer owns — but the walk itself keeps going, because its urls are landing in the stored grid
     * whether or not this tab is looking.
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
 * Starts a link walk for `links`, and follows it.
 *
 * Resolves `ready` with `{ status: "attached", job, running, joined }` as soon as the server has
 * answered — including when it answers "there was nothing to do" — so the caller can claim ownership
 * and release the button without waiting for the walk.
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
export function startLinkFetch(links, { onSnapshot, fetchImpl, timer, intervalMs, maxFailures, force = false } = {}) {
  const view = createLinkView({ onSnapshot, fetchImpl, timer, intervalMs, maxFailures });
  const doFetch = fetchImpl ?? ((url, init) => /** @type {Promise<Response>} */ (fetch(url, init)));

  void (async () => {
    const answer = await requestJson(doFetch, "/links", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(force ? { links, force: true } : { links }),
    });
    if (!answer) return view.over("error", "The server didn't answer.");
    if (answer.message) return view.over("error", answer.message);
    // `idle` is a real answer, not a failure — the server has no walk because there was nothing to
    // chase — and it's reported as attached-but-not-running so the caller can release the button
    // rather than treat it as an error.
    if (!answer.value || answer.value.idle) return view.over("attached");
    view.follow({ status: "attached", joined: answer.value.joined }, answer.value);
  })();

  return view;
}

/**
 * Follows a walk this page did not start, or one it started before it reloaded.
 *
 * `job` is the id this tab claimed. With one, the page asks for *that* walk — and if it has been
 * forgotten, gets a `404`, which is idle: those clips are already resolved or already abandoned, and
 * adopting whichever walk happens to be running would paint somebody else's progress over them.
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
export function watchRunningLinks({
  job = "",
  onSnapshot,
  fetchImpl,
  timer,
  intervalMs,
  maxFailures,
} = {}) {
  const view = createLinkView({ onSnapshot, fetchImpl, timer, intervalMs, maxFailures });
  const doFetch = fetchImpl ?? ((url, init) => /** @type {Promise<Response>} */ (fetch(url, init)));

  void (async () => {
    const answer = await requestJson(doFetch, `/links${job ? `?job=${encodeURIComponent(job)}` : ""}`);
    if (!answer) return view.over("error", "The server didn't answer.");
    if (answer.message) return view.over("error", answer.message);
    const snapshot = answer.value;
    if (!snapshot || snapshot.idle) return view.over("attached");
    // A walk that finished between this tab closing and coming back goes through `follow` like any
    // other, rather than being reported as "nothing running": `follow` says so just as plainly, and
    // it carries the counts, which is the only way this page can still tell the user that N clips
    // couldn't be read while it was away.
    // No `joined` at all, exactly as a bare `GET /profile` leaves it: the server genuinely doesn't
    // know how this viewer arrived — it could be the tab that started the walk coming back from a
    // reload, or a second tab that never started one. The tab's own claim is what settles it.
    view.follow({ status: "attached" }, snapshot);
  })();

  return view;
}
