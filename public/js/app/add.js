// @ts-check

import { requestJson } from "../lib/http.js";
import { createJobPoll } from "../lib/job-poll.js";

/**
 * Follows one fetch from either the starting or watching side. The view exposes `ready`, `promise`,
 * snapshots, and a `cancel()` that also works before a job id is known.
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
  /** The job whose event cursor `seenCount` belongs to. */
  let seenJob = "";
  /** The most recent answer, which is what the fetch's end reports. */
  /** @type {any} */
  let last = null;

  function accept(/** @type {any} */ snapshot) {
    if (abandoned) return;
    const job = typeof snapshot?.job === "string" ? snapshot.job : jobId;
    if (job !== seenJob) {
      seenJob = job;
      seenCount = 0;
    }
    const seen = Number.isInteger(snapshot?.seen) ? snapshot.seen : null;
    // Polls, appends and sweeps can overlap. A lower cursor is an older answer, not a new event.
    if (seen !== null && seen < seenCount) return;
    last = snapshot;
    if (seen !== null) seenCount = seen;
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
      startNow: false,
      onEnd: (end) => {
        finish(end.status === "finished" ? "finished" : end.status);
      },
    });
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
      if (!snapshot || snapshot.idle || (jobId && snapshot.job !== jobId)) return;
      accept(snapshot);
    },
    /**
     * Adds links to the current fetch without starting duplicate work. The result reports whether they
     * joined this view, another job, or no job, and whether the request failed.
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
      if (!answer) return { status: "error", message: "The server didn't answer." };
      if (answer.message) return { status: "error", message: answer.message };

      const snapshot = answer.value;
      if (!snapshot || snapshot.idle) {
        return { status: "idle", message: "The server had nothing to do with those links." };
      }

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
      attach({ status: "detached", running: false });
      settlePromise({ status: "detached", ...lastish() });
    },
  };
}

/**
 * Starts a fetch for `links` and follows it. `ready` resolves as soon as the server answers,
 * including when there was nothing to do, so the caller can release the button immediately.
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
      body: JSON.stringify({ links, ...(force ? { force: true } : {}), ...(sweep ? { sweep: true } : {}) }),
    });
    if (!answer) return view.over("error", { message: "The server didn't answer." });
    if (answer.message) return view.over("error", { message: answer.message });
    const snapshot = answer.value;
    if (!snapshot || snapshot.idle) return view.over("attached", { nothingNew: Boolean(snapshot?.nothingNew) });
    view.follow({ status: "attached", joined: Boolean(snapshot.joined) }, snapshot);
  })();

  return view;
}

/**
 * Follows a fetch this page did not start, or one it started before reloading. With only one fetch
 * running, an omitted id selects that fetch or returns `{ idle: true }` for reloads and new tabs.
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
    view.follow({ status: "attached" }, snapshot);
  })();

  return view;
}
