// @ts-check
// Starting and watching the server's fetch, from the page.
//
// The page used to stitch "Fetch clips" together from four requests — a profile scrape, a paste
// lookup, a link walk and a size pass — passing each stage's output through the tab, which is what a
// reload threw away. It moved onto the server (see ../../../src/jobs/add-jobs.js); this module is only
// the asking and the viewing of it, the same arrangement the save already has.
//
// One thing follows, because it changes what the page may assume: the job writes its answers into the
// *server's* grid as it learns them, so the page's copy is a repaint of what the job echoes, never the
// thing the job reads. A page that closes mid-fetch loses nothing but the drawing.
//
// There is no ownership here. A fetch is one shared job and any tab may stop it, so the page never
// has to work out whether a job it can see is a job it is allowed to cancel.
//
// Everything is injectable (`fetchImpl`, `timer`) because the interesting failures are timing
// failures — a cancel clicked before the job id exists, a poll that answers after the tab has moved
// on — and a test that waits for a real timer isn't a test anyone runs.

import { requestJson } from "../lib/http.js";
import { createJobPoll } from "../lib/job-poll.js";

/**
 * Follows one fetch, from whichever side of it the caller is on.
 *
 * Both entry points below build one of these, and they are the same shape the save's watch is: a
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
function createAddView({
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
    /** @type {{ status: string, job?: string, running?: boolean, joined?: boolean, nothingNew?: boolean, message?: string }} */ outcome,
  ) => {
    if (settled) return;
    settled = true;
    settleReady(outcome);
  };

  /**
   * Ends the view without ever following a fetch: the server refused, or had nothing to do.
   *
   * Both promises have to settle. The caller reads `ready` to decide whether it owns anything and
   * awaits `promise` to put the page's flags back; settle one and not the other and the page is left
   * holding a fetch that will never report.
   */
  const over = (/** @type {string} */ status, /** @type {object} */ extra = {}) => {
    attach({ status, running: false, ...extra });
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
  /**
   * How many events the page has applied, echoed back as `?seen=` so the server skips them.
   *
   * It's the job's own count rather than a tally of what arrived, which is what makes it
   * self-correcting: a poll that was dropped or never sent costs nothing, because the next snapshot
   * restates the number.
   */
  let seenCount = 0;
  /** The most recent answer, which is what the fetch's end reports. */
  /** @type {any} */
  let last = null;

  function accept(/** @type {any} */ snapshot) {
    if (abandoned) return;
    last = snapshot;
    if (Number.isInteger(snapshot?.seen)) seenCount = snapshot.seen;
    onSnapshot(snapshot);
  }

  function finish(/** @type {string} */ outcome) {
    poll?.stop();
    poll = null;
    settlePromise({ status: outcome, ...lastish() });
  }

  /**
   * The counts a caller reports to the user, read off whatever the last answer carried.
   *
   * They're the job's own counters rather than anything tallied here, because a page that reloaded
   * mid-fetch has no memory of the clips it missed and still owes the user an honest "Added N".
   */
  function lastish() {
    const num = (/** @type {string} */ key) => Number(last?.[key]) || 0;
    return {
      total: num("total"),
      read: num("read"),
      added: num("added"),
      failed: num("failed"),
      dropped: num("dropped"),
      urlsFailed: num("urlsFailed"),
      // Which limit ended the fetch — "count" or "time" — or "" when it simply finished. A page that
      // can't tell them apart tells the user the wrong thing about the clips that never got answered.
      stopped: typeof last?.stopped === "string" ? last.stopped : "",
      error: typeof last?.error === "string" ? last.error : "",
      cancelled: last?.state === "cancelled",
    };
  }

  /** Starts the poll that follows the fetch, once there's a snapshot to follow on from. */
  function watch() {
    if (abandoned || poll) return;
    poll = createJobPoll({
      path: "/add",
      job: jobId,
      seen: () => seenCount,
      onSnapshot: accept,
      fetchImpl,
      ...(timer ? { timer } : {}),
      ...(intervalMs !== undefined ? { intervalMs } : {}),
      ...(maxFailures !== undefined ? { maxFailures } : {}),
      // The caller already holds a snapshot — the POST that started the fetch or the GET that found
      // it — so asking again immediately would be the same answer twice.
      startNow: false,
      onEnd: (end) => {
        // `gone` and `lost` are the poll giving up on the fetch, not the fetch ending: the job is on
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
    void requestJson(fetchImpl, `/add?job=${encodeURIComponent(jobId)}`, { method: "DELETE" });
    poll?.refresh();
  }

  /**
   * Applies the first snapshot: what the page is now doing, and whether there's anything to watch.
   *
   * @param {{ status: string, joined?: boolean, nothingNew?: boolean }} attachInfo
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
    /** Ends the view with no fetch to follow — see `over`. */
    over,
    /** Applies the first snapshot and starts following the fetch it came from — see `follow`. */
    follow,
    /** The job id, once known. */
    jobId: () => jobId,
    /**
     * Asks the server to stop the fetch.
     *
     * Clicked before the start request has come back, there's no id to name yet — so the click is
     * remembered and sent as soon as there is. Dropping it would leave the fetch running and the
     * button stuck on "Stopping…".
     */
    cancel() {
      cancelRequested = true;
      sendCancel();
    },
    /**
     * Asks the server to finish whatever its own grid still owes, without naming a clip.
     *
     * The page has no idea which cards are missing a disguised link or an unmeasured size — it has
     * only the copy it's drawing — and the server can read its own grid for free. Sent on the same
     * path as everything else, so a fetch that's already running takes the extra work into the job
     * it's running rather than starting a second one over the same clip pages.
     */
    async sweep() {
      if (abandoned) return;
      const answer = await requestJson(fetchImpl, "/add", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ links: [], sweep: true }),
      });
      const snapshot = answer?.value;
      // Either nothing was owed (an idle answer) or a fetch this view doesn't follow has taken the
      // work. Both are fine: the page's own poll will show whatever comes of it.
      if (!snapshot || snapshot.idle || (jobId && snapshot.job !== jobId)) return;
      accept(snapshot);
    },
    /**
     * Adds `links` to the fetch this view is following.
     *
     * A page that has adopted more clips — a sibling tab's write, a second paste, an "ask again" on a
     * refused card — needs those clips in the fetch, but not a second fetch over the work the first is
     * already paying for. The server appends the ones it hasn't queued and answers with the same job,
     * so this is one small request that paints whatever it happened to resolve.
     *
     * The answer is reported rather than swallowed because the caller has usually already changed the
     * page on the strength of it: "ask again" clears the card's refusal before asking, so a caller that
     * isn't told the ask went nowhere leaves a card that looks queued and is not.
     *
     * `status` is one of:
     *   `"ok"`       — the links joined the fetch this view follows, and its snapshot has been drawn.
     *   `"new-job"`  — they joined a *different* fetch, because the one this view followed has ended.
     *                  The links are safe; this view just isn't the one watching them any more, and it
     *                  can't hand its own snapshot over because its caller has already stopped drawing
     *                  it. The caller should attach to the running fetch instead.
     *   `"idle"`     — the server took the links and did nothing with them.
     *   `"error"`    — the server refused, or never answered.
     *
     * @returns {Promise<{ status: "ok" | "new-job" | "idle" | "error", message: string }>}
     */
    async append(/** @type {string[]} */ links, { force = false } = {}) {
      if (abandoned || !links.length) return { status: "error", message: "" };
      const answer = await requestJson(fetchImpl, "/add", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(force ? { links, force: true } : { links }),
      });
      // No answer at all, or an answer that refused: either way the links never reached a job, and the
      // caller is the only place that knows what it already promised the user about them.
      if (!answer) return { status: "error", message: "The server didn't answer." };
      if (answer.message) return { status: "error", message: answer.message };

      const snapshot = answer.value;
      if (!snapshot || snapshot.idle) {
        return { status: "idle", message: "The server had nothing to do with those links." };
      }

      // A different id means the fetch this view followed has finished and another has taken its place.
      if (jobId && snapshot.job && snapshot.job !== jobId) return { status: "new-job", message: "" };

      accept(snapshot);
      return { status: "ok", message: "" };
    },
    /**
     * Stops watching without touching the fetch.
     *
     * A page that has been cleared, or is showing a different grid, must stop drawing a fetch it no
     * longer owns — but the fetch itself keeps going, because its clips are landing in the stored grid
     * whether or not this tab is looking.
     */
    abandon() {
      abandoned = true;
      poll?.stop();
      poll = null;
      // Both promises settle. A caller that had already started `await ready` would otherwise sit on a
      // promise that can never answer — which is a hang, not a leak, for anything that awaits the view
      // (the boot sequence does, so a "Clear queue" mid-resume would stall the page's startup).
      attach({ status: "detached", running: false });
      settlePromise({ status: "detached", ...lastish() });
    },
  };
}

/**
 * Starts a fetch for `links`, and follows it.
 *
 * Resolves `ready` with `{ status: "attached", job, running, joined }` as soon as the server has
 * answered — including when it answers "there was nothing to do" — so the caller can release the
 * button without waiting for the fetch.
 *
 * @param {string[]} links
 * @param {{
 *   onSnapshot?: (snapshot: any) => void,
 *   fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>,
 *   timer?: any,
 *   intervalMs?: number,
 *   maxFailures?: number,
 *   force?: boolean,
 *   sweep?: boolean,
 * }} [options]
 */
export function startAdd(links, { onSnapshot, fetchImpl, timer, intervalMs, maxFailures, force = false, sweep = false } = {}) {
  const view = createAddView({ onSnapshot, fetchImpl, timer, intervalMs, maxFailures });
  const doFetch = fetchImpl ?? ((url, init) => /** @type {Promise<Response>} */ (fetch(url, init)));

  void (async () => {
    const answer = await requestJson(doFetch, "/add", {
      method: "POST",
      headers: { "content-type": "application/json" },
      // Both flags ride along when both were asked for: a body that dropped `sweep` would turn
      // "finish what the grid owes" into an empty paste, which the server refuses outright.
      body: JSON.stringify({ links, ...(force ? { force: true } : {}), ...(sweep ? { sweep: true } : {}) }),
    });
    if (!answer) return view.over("error", { message: "The server didn't answer." });
    if (answer.message) return view.over("error", { message: answer.message });
    const snapshot = answer.value;
    // Two kinds of "nothing happened", and the page says them differently. `nothingNew` is a real
    // answer about real links that are all already finished; a bare `idle` would be the same shape as
    // "I have no job", which is a different sentence.
    if (!snapshot || snapshot.idle) return view.over("attached", { nothingNew: Boolean(snapshot?.nothingNew) });
    view.follow({ status: "attached", joined: Boolean(snapshot.joined) }, snapshot);
  })();

  return view;
}

/**
 * Follows a fetch this page did not start, or one it started before it reloaded.
 *
 * There's only ever one fetch running, so a page that names no id is asking the right question: it
 * gets whichever fetch is going, or `{ idle: true }`. That's what makes a reload and a second tab the
 * same code path — both arrive, both ask, both draw whatever the answer turns out to be.
 *
 * @param {{
 *   onSnapshot?: (snapshot: any) => void,
 *   fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>,
 *   timer?: any,
 *   intervalMs?: number,
 *   maxFailures?: number,
 * }} [options]
 */
export function watchRunningAdd({ onSnapshot, fetchImpl, timer, intervalMs, maxFailures } = {}) {
  const view = createAddView({ onSnapshot, fetchImpl, timer, intervalMs, maxFailures });
  const doFetch = fetchImpl ?? ((url, init) => /** @type {Promise<Response>} */ (fetch(url, init)));

  void (async () => {
    const answer = await requestJson(doFetch, "/add");
    if (!answer) return view.over("error", { message: "The server didn't answer." });
    if (answer.message) return view.over("error", { message: answer.message });
    const snapshot = answer.value;
    if (!snapshot || snapshot.idle) return view.over("attached");
    // A fetch that finished while this tab was closed goes through `follow` like any other rather than
    // being reported as "nothing running": `follow` carries the counts, which is the only way this page
    // can still tell the user what happened while it was away.
    view.follow({ status: "attached" }, snapshot);
  })();

  return view;
}
