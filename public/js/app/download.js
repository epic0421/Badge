// @ts-check
// Getting videos from the server and saving them to disk.
//
// The server downloads each selected clip straight into its output folder (see POST /download),
// streaming to disk so neither the page nor the server ever holds a whole clip in memory. The POST
// answers `202` with the batch's snapshot — its id, its totals and its work list — and the page then
// asks how it's going by polling `GET /download` (see ../lib/job-poll.js for why that's a poll
// rather than a stream the page holds open).
//
// The batch itself belongs to the server, not to this fetch: closing the connection only stops this
// page asking. Only one batch runs at a time, so a second tab that asks to save is refused — its
// clips are not added to the batch in flight, and the page says so rather than reporting that tab's
// clips were saved.

import { createJobPoll } from "../lib/job-poll.js";
import { requestJson } from "../lib/http.js";
import { formatBytes } from "../lib/format.js";
// Relative, not the "@shared/" import-map specifier: this module is loaded directly by `node --test`.
import { localTimeZone } from "../../../shared/timezone.js";

/** @typedef {import("../lib/job-poll.js").Timer} Timer */

/**
 * One answer from `GET /download` or the `202` that started the batch, as it arrives off the wire.
 * Typed loosely on purpose: it's the server's JSON, and the only thing this module relies on is that
 * the counts are numbers-ish and `running` is a boolean-ish.
 *
 * @typedef {Record<string, any>} SaveSnapshot
 */

/**
 * How a save ended, as seen by the page that started or watched it. `lost` and `gone` mean the
 * *watching* failed, not the batch — the server may still be saving.
 *
 * @typedef {{ status: "done" | "cancelled", ok: number, failed: number, message?: string }
 *   | { status: "error", message: string }
 *   | { status: "busy" | "idle" | "lost" | "gone" | "detached" }} SaveOutcome
 */

/** What the first answer carries, once the page has attached to a batch. */
/** @typedef {{ status: "attached", job: string, total: number, running: boolean, clips: SaveSnapshot[] }} SaveAttached */

/** The options both entry points pass through to the poller. */
/** @typedef {{ onSnapshot?: (snapshot: SaveSnapshot) => void, fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>, timer?: Timer, intervalMs?: number, maxFailures?: number }} SaveViewOptions */

/**
 * Asks the server to download the given clips into its output folder, reporting progress as it goes.
 *
 * Returns a handle:
 *   `promise` resolves once the whole batch is over:
 *     { status: "done", ok, failed }        — every clip was attempted; `ok`/`failed` are counts.
 *     { status: "error", message }          — the server refused before any clip ran; show `message`.
 *     { status: "busy" }                    — another batch is already running; these clips were
 *                                             not saved, so say so rather than reporting counts.
 *     { status: "cancelled", ok, failed }   — the user hit Cancel part way through.
 *     { status: "lost" }                    — the page stopped being able to reach the server. The
 *                                             batch is probably still running; it isn't this page's
 *                                             to report.
 *   `ready` resolves as soon as the server answers, with { status, job, total, running, clips } —
 *     the job id is what lets the page stop this exact batch on the server, so it has to be captured
 *     the moment it's known rather than when the batch ends.
 *   `cancel` stops the batch on the server — not just this view of it — so a clip that was
 *     mid-write is discarded rather than left to finish for nobody.
 *
 * `onSnapshot(snapshot)` is called for every answer, so the caller can drive a progress bar.
 */
/**
 * @param {import("./state.js").Clip[]} clips
 * @param {SaveViewOptions} [options]
 */
export function startDownload(clips, { onSnapshot, fetchImpl = (url, init) => fetch(url, init), timer, intervalMs, maxFailures } = {}) {
  const view = createSaveView({ onSnapshot, fetchImpl, timer, intervalMs, maxFailures });

  view.run(async () => {
    const answer = await requestJson(fetchImpl, "/download", {
      method: "post",
      headers: {
        "content-type": "application/json",
        // Tell the server our zone by name, so it stamps the batch folder — and every file's date
        // and time — with our wall-clock time even when the server itself runs in UTC. A name rather
        // than a UTC offset because an offset is a fact about one moment: it was an hour out for half
        // the year in every zone that changes its clocks.
        "x-badge-tz": localTimeZone(),
      },
      body: JSON.stringify(buildDownloadEntries(clips)),
    });

    if (!answer) return view.fail("Couldn't reach the server.");
    // A batch is already running — another tab's, or one this page lost by reloading. Its clips are
    // not ours, and only one save runs at a time (they share the one CDN socket pool), so this
    // request is refused rather than started.
    //
    // Watching the other batch from here would be a lie: the page would report "Saved N clips" from a
    // batch that counts *that* one, while the clips the user actually ticked were never fetched.
    if (answer.status === 409) return view.busy();
    if (answer.message) return view.fail(answer.message);
    return view.follow(answer.value);
  });

  return view.handle;
}

/**
 * Watches whichever batch the server is running, without starting one.
 *
 * This is how a page comes back to a save it lost by reloading, and how a tab that opened while a
 * save was already running draws it: the batch has been running on the server's clock the whole
 * time, so the page asks, is drawn from the answer, and keeps asking. The page is a *viewer* of that
 * batch, not its owner — it must not cancel it when it goes away again (see the departure handlers
 * in main.js).
 *
 * Same handle shape as `startDownload`, with one extra `ready` status:
 *   `{ status: "idle" }` — nothing is running, which is the normal case and not an error.
 *   `{ status: "attached", job, total, running, clips }` — there's a batch, and `promise` follows it.
 */
/** @param {SaveViewOptions} [options] */
export function watchRunningDownload({ onSnapshot, fetchImpl = (url, init) => fetch(url, init), timer, intervalMs, maxFailures } = {}) {
  const view = createSaveView({ onSnapshot, fetchImpl, timer, intervalMs, maxFailures });

  view.run(async () => {
    const answer = await requestJson(fetchImpl, "/download");
    // 404 is the documented answer to "is anything running?" when nothing is, and a page that can't
    // reach the server at all falls back to an idle load rather than an error — the batch, if there
    // is one, is still running and the next load will find it again.
    // A `404` that names a job the server has forgotten is also idle: those clips aren't the ones this
    // tab asked for.
    if (!answer || answer.notFound || answer.value?.idle) return view.idle();
    if (answer.message) return view.fail(answer.message);
    return view.follow(answer.value);
  });

  return view.handle;
}

/**
 * The half both entry points share: settle `ready` from the first snapshot, then poll until the
 * batch says it's finished, and report the outcome from the last answer.
 *
 * `follow` is called with the first snapshot whether that came from the POST that started the batch
 * or from a `GET` that found it, which is the point: the two are the same job and are drawn the same
 * way from here on.
 */
/**
 * @param {{
 *   onSnapshot?: (snapshot: SaveSnapshot) => void,
 *   fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>,
 *   timer?: Timer,
 *   intervalMs?: number,
 *   maxFailures?: number,
 * }} options
 */
function createSaveView({
  onSnapshot = () => {},
  fetchImpl = (/** @type {string} */ url, /** @type {RequestInit | undefined} */ init) => fetch(url, init),
  timer,
  intervalMs,
  maxFailures,
}) {
  /** The watch, once there's a batch to watch; null while the start request is still out. */
  /** @type {ReturnType<typeof createJobPoll> | null} */
  let poll = null;
  /** The last snapshot the page drew, which is the tally the outcome is reported from. */
  /** @type {SaveSnapshot | null} */
  let last = null;
  /**
   * How many of the batch's cards this page already holds, reported back as `?seen=` so a running
   * batch stops re-sending its whole work list on every poll.
   *
   * The batch's list is fixed the moment it starts, so the answer that attached us carried all of it
   * and this is simply that length from then on — a poll then comes back with an empty `clips`, which
   * is all the progress bar needs alongside its counts. A finished batch ignores `seen` and sends the
   * full list, which is where the saved and failed cards are read from.
   */
  let seenCount = 0;
  /**
   * True when the user hit Cancel before the batch had an id to stop.
   *
   * The Cancel button is live the instant the start request goes out, but the id only exists once the
   * server answers — so a fast click arrives with nothing to name. Rather than dropping it, remember
   * it and send the stop the moment `follow` learns the id.
   */
  let cancelRequested = false;

  // Both promises are resolved from a callback assigned during construction, so they're declared
  // first and claimed as resolving the type each one actually carries.
  /** @type {(outcome: SaveOutcome) => void} */
  let settlePromise;
  const promise = new Promise((/** @type {(value: SaveOutcome) => void} */ resolve) => (settlePromise = resolve));
  /** @type {(info: SaveOutcome | SaveAttached) => void} */
  let settleReady;
  const ready = new Promise(
    (/** @type {(value: SaveOutcome | SaveAttached) => void} */ resolve) => (settleReady = resolve),
  );

  /** @param {SaveOutcome} outcome */
  const settle = (outcome) => {
    settleReady(outcome);
    settlePromise(outcome);
  };

  /** @param {string} message @returns {SaveOutcome} */
  const fail = (message) => {
    /** @type {{ status: "error", message: string }} */
    const outcome = { status: "error", message };
    settle(outcome);
    return outcome;
  };
  /** @returns {SaveOutcome} */
  const busy = () => {
    /** @type {{ status: "busy" }} */
    const outcome = { status: "busy" };
    settle(outcome);
    return outcome;
  };
  /** @returns {SaveOutcome} */
  const idle = () => {
    /** @type {{ status: "idle" }} */
    const outcome = { status: "idle" };
    settle(outcome);
    return outcome;
  };

  /** Starts the polling watch and resolves the promise with whatever the batch ends up reporting. */
  /** @param {SaveSnapshot} snapshot @returns {Promise<SaveOutcome>} */
  const follow = (snapshot) =>
    new Promise((resolve) => {
      last = snapshot;
      // Everything the caller needs to draw the bar and the batch's cards, from the one answer that
      // arrived. `running: false` is passed through rather than filtered out: a page that found a
      // batch that had already finished must not lock itself around a bar that will never move.
      settleReady({ status: "attached", ...attachInfo(snapshot) });
      // The answer that got us here carried the whole work list (a page never sends `seen` on the
      // request that attaches it), so from here on we hold all of it and can ask the server to stop
      // re-sending it. `count` is the batch's own total; fall back to the list's length for a server
      // that predates the field.
      seenCount = Number(snapshot.count) || (Array.isArray(snapshot.clips) ? snapshot.clips.length : 0);
      // The answer that got us here is also the first thing the caller draws. The poller's own first
      // request is a second, later answer, so a bar that waited for it would sit blank for a whole
      // poll interval on a page that already knows exactly where the batch is.
      onSnapshot(snapshot);
      // A batch that's already over has nothing left to ask about. Settling from this answer is what
      // a page that reloaded onto a finished save gets, and polling one would be a request per
      // interval for a job that can never change.
      if (snapshot.running === false) {
        settlePromise(counts(snapshot));
        return undefined;
      }
      poll = createJobPoll({
        path: "/download",
        job: snapshot.job,
        seen: () => seenCount,
        fetchImpl,
        timer,
        intervalMs,
        maxFailures,
        // This answer *is* the first one; asking again straight away would be the same request twice.
        startNow: false,
        onSnapshot: (next) => {
          last = next;
          onSnapshot(next);
        },
        onEnd: (end) =>
          resolve(
            // The last snapshot the page saw is the server's own tally, so it's the report even for
            // a batch this page only watched the tail of. "lost" has no tally to speak of: the
            // server stopped answering, and the batch may still be running behind it.
            end.status === "gone"
              ? { status: "gone" }
              : end.status === "lost"
                ? /** @type {SaveOutcome} */ (end)
                : counts(last),
          ),
      });
      // A Cancel that arrived during the start request is honoured now that there's an id to stop.
      if (cancelRequested) void sendCancel();
      return undefined;
    });

  /** Sends the stop for the running batch, then nudges the watch so the page learns it stopped. */
  /** @returns {Promise<void>} */
  const sendCancel = async () => {
    const id = poll?.jobId() ?? "";
    if (!id) return;
    await requestJson(fetchImpl, `/download?job=${encodeURIComponent(id)}`, { method: "delete" });
    // The batch may have finished between the last poll and this request, in which case the next
    // answer is a 404 and the watch settles just the same. Asking now only means the page learns
    // it in a moment rather than on the next tick.
    poll?.refresh();
  };

  return {
    follow,
    fail,
    busy,
    idle,
    /** @param {() => Promise<SaveOutcome>} work */
    run: (work) => {
      work().then(settlePromise, (/** @type {any} */ error) => fail(error?.message || String(error)));
    },
    handle: {
      promise,
      ready,
      /**
       * Asks the server to stop the batch, then keeps watching until it says it has.
       *
       * The watch must outlive the request: the terminal snapshot is the server's own tally, and it's
       * the only thing that settles the promise the caller is awaiting. Stopping the poll here instead
       * leaves the page locked around a bar that will never move, because under polling nothing else
       * ever tells it the batch ended.
       */
      cancel: async () => {
        if (!poll) {
          cancelRequested = true;
          return;
        }
        await sendCancel();
      },
      /** Asks about the batch now rather than on the next tick — see createJobPoll's `refresh`. */
      refresh: () => poll?.refresh(),
      /**
       * Stops asking about the batch, leaving it running. A viewer that didn't start it has no right
       * to stop it — and its watch has to settle all the same, because the caller is awaiting it.
       */
      abandon: () => {
        poll?.stop();
        settle({ status: "detached" });
      },
    },
  };
}

/**
 * What a page needs in order to start drawing: the batch's id, its total, whether it's still going,
 * and the cards it's counting.
 */
/** @param {SaveSnapshot} snapshot */
function attachInfo(snapshot) {
  return {
    job: snapshot.job ?? "",
    total: Number(snapshot.total) || 0,
    running: snapshot.running !== false,
    clips: Array.isArray(snapshot.clips) ? snapshot.clips : [],
  };
}

/**
 * Turns a snapshot into the counts the page reports.
 *
 * The snapshot is the server's own tally, so a page that joined halfway through — or one that
 * reloaded and missed most of the batch — reports the whole batch rather than the clips it happened
 * to be watching for.
 */
/** @param {SaveSnapshot | null} snapshot @returns {SaveOutcome} */
function counts(snapshot) {
  const ok = Number(snapshot?.done) || 0;
  const failed = Number(snapshot?.failed) || 0;
  return {
    status: /** @type {"cancelled" | "done"} */ (snapshot?.cancelled ? "cancelled" : "done"),
    ok,
    failed,
    // Only a batch that never ran carries this — the output folder couldn't be created. The counts
    // alone would read as "every clip failed for its own reason", which is a much less useful thing
    // to tell someone than the one thing they can go and fix.
    ...(snapshot?.error ? { message: String(snapshot.error) } : {}),
  };
}

/**
 * The caption under the progress bar.
 *
 * It deliberately says something the status line above it doesn't. The status line counts the *batch*
 * ("Downloading 37 of 528 · 1.8 GB of 14.2 GB"), which is the number you glance at; the bar's own
 * line names the *file being written right now* and how far into it the bytes have got — the thing
 * you look at when a bar seems to have stopped. Naming the first in-flight clip rather than all of
 * them keeps the line from flickering as clips start and stop.
 *
 * `file`, not `name`: a clip that has just started carries both the raw title (`name`) and the saved
 * filename (`file`, always ending `.mp4`), but one reporting bytes carries only `file` — so preferring
 * the title makes the caption change the moment bytes start flowing.
 *
 * The byte clause is printed only when the CDN has answered with a size. A clip that has just started
 * has no `total` yet, and "0 B of 0 B" is a worse guess than saying nothing.
 */
/**
 * @param {number} finished
 * @param {number} total
 * @param {{ file?: string, name?: string, bytes?: number, total?: number }[]} active
 */
export function progressLabel(finished, total, active) {
  if (!active.length) return `Downloaded ${finished}/${total}`;
  const task = active[0];
  const name = task.file || task.name || "the next clip";
  const bytes = task.total ? ` · ${formatBytes(task.bytes || 0)} of ${formatBytes(task.total)}` : "";
  return `Downloading ${finished}/${total} — ${name}${bytes}`;
}

/**
 * The links of the selected clips, which is all `POST /download` takes.
 *
 * Everything else — the url, the size, and the fields a file's name is built from — is read back from
 * the server's queue, which already holds a copy of this grid. That's what lets a save be started by a
 * tab that never held the clips, and keeps naming out of the page's hands: the server builds each name
 * when the batch starts, from the settings it stores (see `createJob` in src/jobs/download-jobs.js), so
 * a save that outlives its tab is named by the template the user pressed Download with. The page's
 * preview and that writer are the same code, in shared/filename.js.
 *
 * Order is kept, because the batch numbers its clips by position and the page matches a row to its own
 * byte count by that number.
 */
/** @param {import("./state.js").Clip[]} */
function buildDownloadEntries(clips) {
  return clips.map((clip) => clip.link || "");
}

/**
 * Rebuilds a clip record from one stored card.
 *
 * The card fields come straight back, including the two that describe what's already been *paid for*:
 * `probed` (this clip's size is final) and `linkFailed` (Medal refused its link). Without them a
 * restored grid would re-probe sizes it already had — and, worse, the summary would keep a "still
 * counting" plus sign forever, because the page deliberately skips probing a card that arrives with a
 * size and so never marks it final.
 *
 * The fields that describe *work this page is doing* are still left out on purpose. `sizeQueued` would
 * claim a probe this page never started, and `linkWaiting` would claim a walk this page never asked for —
 * so a card whose link is still missing says "getting link…" only once the new page has actually
 * started one (see `restoreQueue`).
 */
/** @param {Record<string, any>} card @returns {import("./state.js").Clip} */
export function clipFromCard(card) {
  return {
    title: card.title ?? "",
    game: card.game ?? "",
    username: card.username ?? "",
    thumbnail: card.thumbnail ?? "",
    link: card.link ?? "",
    url: card.url ?? "",
    date: card.date ?? null,
    sizeBytes: card.size ?? 0,
    // A batch's cards carry their position in the batch, which is also the key the snapshot's
    // `active` list uses. Carrying it across is what lets a row show its own byte count: the page
    // can only match "clip 7 is at 40%" to a clip if the clip knows it is number 7. A stored card
    // has no index, and gets no field.
    ...(Number.isInteger(card.index) ? { index: card.index } : {}),
    // A card that came back with a size has already been asked; a card with none is still open, which
    // is what keeps the summary's "+" meaning something real rather than being permanently on.
    sizeProbed: card.probed === true || (card.size ?? 0) > 0,
    linkFailed: card.linkFailed === true,
    ...(card.linkFailed && card.linkFailedAt ? { linkFailedAt: card.linkFailedAt } : {}),
    // The file this clip was saved as, and when — present only on a clip in the done list. They come
    // back because "already saved" is a fact about the past that nothing on the page can re-derive:
    // the name depends on the template that save used, not the one showing now.
    ...(card.savedAs ? { savedAs: card.savedAs, savedAt: card.savedAt ?? "" } : {}),
    // The record row's own handle, present only on a clip in the done list. The same clip can hold
    // several rows now (it saved, was asked for again, and saved again), and "remove this row" /
    // "download this row again" are per-row — so the page has to carry the id back on the row it's
    // drawing. A queue tile has none, and gets no field.
    ...(card.doneId ? { doneId: card.doneId } : {}),
    // Whether the last batch to try this clip couldn't write it, and what it said. A failed clip stays
    // in the queue, so without these a reload shows it as just another clip nobody has tried — and a
    // second tab never learns the batch happened at all.
    ...(card.failed ? { failed: true, failedAt: card.failedAt ?? "", failedMessage: card.failedMessage ?? "" } : {}),
    // A save job's work list is by definition the clips the user chose, so a card from one is always
    // selected — those cards carry no `selected` field. A card from the stored lists does, and it's the
    // user's own ticking that has to come back.
    selected: card.selected !== false,
  };
}
