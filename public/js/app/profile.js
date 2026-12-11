// Reading a profile as a resumable server job.
//
// A big profile takes a while, so the scrape runs as a job on the server's clock (see
// src/jobs/profile-jobs.js) exactly like a download: it keeps whatever it has read, and the page asks
// how far it's got. A blocking request would throw everything away for a tab that reloaded halfway.
//
// This module is the asking half. `startProfileFetch` begins a scrape; `watchRunningProfile` follows
// one this request didn't start, which is how a page comes back to one it lost by reloading. Both
// call `onSnapshot` for every answer so the caller can drop clips into the collection as they land.
// The asking itself — the timer, the job id, giving up when the server stops answering — is shared
// with the download reader (see ../lib/job-poll.js), and so is the fold below, because the two
// readers have to agree on what an answer means.
//
// An answer (see src/routes/profile.js for the server side):
//   { job, url, state, running, count, clips, newClips }              while it runs
//   { …, username, note, error }                                      once it's over

import { createJobPoll } from "../lib/job-poll.js";
import { requestJson } from "../lib/http.js";

/**
 * Starts scraping `url` and follows the job.
 *
 * Returns a handle:
 *   `promise` resolves once the scrape is over:
 *     { status: "result", username, clips, note, error } — the finished profile.
 *     { status: "cancelled", count }                     — the user hit Cancel.
 *     { status: "error", message }                       — the server refused before starting.
 *     { status: "lost", count }                          — the page stopped being able to reach the
 *                                                          server; the scrape is probably still
 *                                                          running on it.
 *   `ready` resolves as soon as the server answers, with { status, job, url, state, count, joined,
 *     running } — the job id has to be captured the moment it's known, so the page can stop this
 *     exact scrape on the server; `running` says whether there's actually still something to watch.
 *   `cancel` stops the scrape on the server, not just this view of it.
 *
 * `onSnapshot(snapshot)` is called for each answer, so the caller can add clips as they arrive.
 */
export function startProfileFetch(url, { onSnapshot, fetchImpl = (u, init) => fetch(u, init), timer, intervalMs, maxFailures } = {}) {
  const view = createScrapeView({ onSnapshot, fetchImpl, timer, intervalMs, maxFailures });

  view.run(async () => {
    const answer = await requestJson(fetchImpl, "/profile", {
      method: "post",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ url }),
    });

    if (!answer) return view.fail("Couldn't reach the server.");
    if (answer.message) return view.fail(answer.message);
    return view.follow(answer.value);
  });

  return view.handle;
}

/**
 * Follows a scrape that's already running, without starting one.
 *
 * This is how a page comes back to a profile read it lost by reloading, and how a tab that opened
 * mid-read draws it: the scrape has been running on the server's clock the whole time, so the page
 * asks, is drawn from the answer, and keeps asking. Like `watchRunningDownload`, the page is a
 * *viewer* of that scrape rather than its owner, so it must not cancel it when it goes away again
 * (see the departure handlers in main.js) — the scrape belongs to whoever asked for it, and a page
 * that merely looked at it has no right to stop it.
 *
 * `job` names the scrape to follow. Up to four read at once and a bare `GET` asks about whichever
 * one the server happens to list first, so a tab that reloads mid-read would otherwise land on a
 * different profile's scrape and start filling its grid. With an id the page gets the scrape it
 * actually started — or, if that one has finished and been forgotten, a `404`.
 *
 * Same handle shape as `startProfileFetch`, with one extra `ready` status:
 *   `{ status: "idle" }` — nothing to follow, which is the normal case and not an error.
 *   `{ status: "attached", job, url, state, count, running }` — there's a scrape, and `promise`
 *     follows it to its end.
 */
export function watchRunningProfile({ onSnapshot, job, fetchImpl = (u, init) => fetch(u, init), timer, intervalMs, maxFailures } = {}) {
  const view = createScrapeView({ onSnapshot, fetchImpl, timer, intervalMs, maxFailures });

  view.run(async () => {
    // An id is asked for by id and nothing else. If it's gone — finished and forgotten — the page
    // goes idle rather than adopting whichever scrape happens to be running: those clips aren't the
    // ones this tab asked for, and filling the grid with them would look like a result.
    const answer = await requestJson(
      fetchImpl,
      `/profile${job ? `?job=${encodeURIComponent(job)}` : ""}`,
    );
    // `idle` is the server's ordinary "nothing is running" answer to a question that named no job.
    // A `404` here is a page that named a job which has been forgotten — also idle, since those
    // clips aren't the ones this tab asked for.
    if (!answer || answer.notFound || answer.value?.idle) return view.idle();
    if (answer.message) return view.fail(answer.message);
    return view.follow(answer.value);
  });

  return view.handle;
}

/**
 * Builds the reader both entry points share: settle `ready` from the first answer, then poll until
 * the scrape says it's over, and settle the promise on whatever the last answer said.
 *
 * `view.follow` is called from the first answer rather than once the request resolves because that's
 * the earliest point the id exists — which is when the caller can store it, so it can stop *this*
 * scrape on the server. `running` tells a page that came back to a finished scrape to skip the
 * progress UI: there's nothing left to watch. `joined` says this request joined a scrape it didn't
 * start, which is the only thing that lets the page tell "my scrape" from "someone else's" when
 * deciding whether to cancel on the way out.
 */
function createScrapeView({ onSnapshot = () => {}, fetchImpl, timer, intervalMs, maxFailures }) {
  let poll = null;
  let last = null;
  let count = 0;
  /** True once the caller has walked away, so a stopped watch isn't read as a lost server. */
  let abandoned = false;
  /**
   * True when the user hit Cancel before the scrape had an id to stop — see the same field in
   * ./download.js. The button is live during the start request, but the id only exists once the
   * server answers, so a fast click is remembered and sent from `follow`.
   */
  let cancelRequested = false;

  let settlePromise;
  const promise = new Promise((resolve) => (settlePromise = resolve));
  let settleReady;
  const ready = new Promise((resolve) => (settleReady = resolve));

  const settle = (outcome) => {
    settleReady(outcome);
    settlePromise(outcome);
  };

  const fail = (message) => {
    const outcome = { status: "error", message };
    settle(outcome);
    return outcome;
  };
  const idle = () => {
    const outcome = { status: "idle" };
    settle(outcome);
    return outcome;
  };

  const follow = (snapshot) =>
    new Promise((resolve) => {
      last = snapshot;
      count = Number(snapshot.count) || 0;
      settleReady({ status: "attached", ...attachInfo(snapshot) });
      // The answer that got us here is also the first thing the caller draws — see the same note in
      // ./download.js. A page that reloaded mid-read would otherwise wait a poll interval to see the
      // clips the server had already read.
      onSnapshot(snapshot);
      // A scrape that's already over has nothing left to ask about — see the same note in ./download.js.
      if (snapshot.running === false) {
        settlePromise(outcome(snapshot));
        return undefined;
      }
      poll = createJobPoll({
        path: "/profile",
        job: snapshot.job,
        // The scrape's list grows, so the caller says how much of it it already holds and the server
        // sends only the rest.
        seen: () => count,
        fetchImpl,
        timer,
        intervalMs,
        maxFailures,
        // This answer *is* the first one; asking again straight away would be the same request twice.
        startNow: false,
        onSnapshot: (next) => {
          last = next;
          if (typeof next.count === "number") count = next.count;
          onSnapshot(next);
        },
        onEnd: (end) => resolve(end.status === "gone" ? { status: "gone" } : end.status === "lost" ? { status: "lost", count } : outcome(last)),
      });
      // A Cancel that arrived during the start request is honoured now that there's an id to stop.
      if (cancelRequested) void sendCancel();
      return undefined;
    });

  /** Sends the stop for the running scrape, then nudges the watch so the page learns it stopped. */
  const sendCancel = async () => {
    const id = poll?.jobId() ?? "";
    if (!id) return;
    await requestJson(fetchImpl, `/profile?job=${encodeURIComponent(id)}`, { method: "delete" });
    poll?.refresh();
  };

  return {
    follow,
    fail,
    idle,
    run: (work) => {
      work().then(settlePromise, (error) => fail(error?.message || String(error)));
    },
    handle: {
      promise,
      ready,
      /**
       * Asks the server to stop the scrape, then keeps watching until it says it has — see the same
       * method in ./download.js for why the watch has to outlive the request, and for the deferred
       * case: a Cancel during the start request is remembered and sent from `follow`.
       */
      cancel: async () => {
        if (!poll) {
          cancelRequested = true;
          return;
        }
        await sendCancel();
      },
      /** Asks about the scrape now rather than on the next tick — see createJobPoll's `refresh`. */
      refresh: () => poll?.refresh(),
      /**
       * Stops asking about the scrape, leaving it running. A page that merely joined another tab's
       * read has no right to stop it — and its watch has to settle all the same, because the caller
       * is awaiting it.
       */
      abandon: () => {
        abandoned = true;
        poll?.stop();
        settle({ status: "lost", count });
      },
      isAbandoned: () => abandoned,
    },
  };
}

/**
 * What a page needs in order to start drawing: the scrape's id, whose profile it's reading, how many
 * clips it has, and whether there's anything left to watch.
 */
function attachInfo(snapshot) {
  return {
    job: snapshot.job ?? "",
    url: snapshot.url,
    state: snapshot.state,
    count: Number(snapshot.count) || 0,
    running: snapshot.running !== false,
    // Deliberately *not* `Boolean(snapshot.joined)`. A `GET` carries no `joined` at all, and the page
    // has to be able to tell "the server told me I started this" from "the server has no idea how I
    // got here" — the second case is settled by the tab's own claim, not by a coerced `false` that
    // reads as an answer.
    joined: snapshot.joined,
  };
}

/**
 * The scrape's outcome, read off its last answer.
 *
 * A scrape that finished reports `{ username, clips, note, error }`. One that was cancelled reports
 * the count it reached.
 */
function outcome(snapshot) {
  if (snapshot.state === "cancelled") return { status: "cancelled", count: Number(snapshot.count) || 0 };
  return {
    status: "result",
    username: snapshot.username ?? "",
    clips: Array.isArray(snapshot.clips) ? snapshot.clips : [],
    note: snapshot.note ?? "",
    error: snapshot.error ?? "",
  };
}
