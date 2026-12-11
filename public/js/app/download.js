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

import { makeFilename } from "../lib/filename.js";
import { createJobPoll } from "../lib/job-poll.js";
import { requestJson } from "../lib/http.js";
import { readNdjson } from "../lib/ndjson.js";
// Relative, not the "@shared/" import-map specifier: this module is loaded directly by `node --test`.
import { clipKey } from "../../../shared/medal-links.js";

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
export function startDownload(clips, { onSnapshot, fetchImpl = (url, init) => fetch(url, init), timer, intervalMs, maxFailures } = {}) {
  const view = createSaveView({ onSnapshot, fetchImpl, timer, intervalMs, maxFailures });

  view.run(async () => {
    const answer = await requestJson(fetchImpl, "/download", {
      method: "post",
      headers: {
        "content-type": "application/json",
        // Tell the server our UTC offset (minutes, getTimezoneOffset's sign) so it stamps the
        // batch folder with our wall-clock time even when the server itself runs in UTC.
        "x-badge-tz": String(new Date().getTimezoneOffset()),
      },
      body: JSON.stringify(buildDownloadEntries(clips)),
    });

    if (!answer) return view.fail("Couldn't reach the server.");
    // A batch is already running — another tab's, or one this page lost by reloading. Its clips are
    // not ours, and only one save runs at a time (they share the one CDN socket pool), so this
    // request is refused rather than started.
    //
    // Watching the other batch from here would be a lie: the page would report "Saved N clips" from
    // a batch that counts *that* one, while the clips the user actually ticked were never fetched.
    // Report it as busy and let the user wait for the first one to finish.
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
export function watchRunningDownload({ onSnapshot, fetchImpl = (url, init) => fetch(url, init), timer, intervalMs, maxFailures } = {}) {
  const view = createSaveView({ onSnapshot, fetchImpl, timer, intervalMs, maxFailures });

  view.run(async () => {
    const answer = await requestJson(fetchImpl, "/download");
    // 404 is the documented answer to "is anything running?" when nothing is, and a page that can't
    // reach the server at all falls back to an idle load rather than an error — the batch, if there
    // is one, is still running and the next load will find it again.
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
 * The half both entry points share: settle `ready` from the first snapshot, then poll until the
 * batch says it's finished, and report the outcome from the last answer.
 *
 * `follow` is called with the first snapshot whether that came from the POST that started the batch
 * or from a `GET` that found it, which is the point: the two are the same job and are drawn the same
 * way from here on.
 */
function createSaveView({ onSnapshot = () => {}, fetchImpl, timer, intervalMs, maxFailures }) {
  let poll = null;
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
  /** True once the caller has walked away, so a stopped watch isn't read as a lost server. */
  let abandoned = false;
  /**
   * True when the user hit Cancel before the batch had an id to stop.
   *
   * The Cancel button is live the instant the start request goes out, but the id only exists once the
   * server answers — so a fast click arrives with nothing to name. Rather than dropping it, remember
   * it and send the stop the moment `follow` learns the id. Without this, a Cancel pressed during the
   * round trip did nothing at all and the batch ran on.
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
  const busy = () => {
    const outcome = { status: "busy" };
    settle(outcome);
    return outcome;
  };
  const idle = () => {
    const outcome = { status: "idle" };
    settle(outcome);
    return outcome;
  };

  /** Starts the polling watch and resolves the promise with whatever the batch ends up reporting. */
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
            end.status === "gone" ? { status: "gone" } : end.status === "lost" ? end : counts(last),
          ),
      });
      // A Cancel that arrived during the start request is honoured now that there's an id to stop.
      if (cancelRequested) void sendCancel();
      return undefined;
    });

  /** Sends the stop for the running batch, then nudges the watch so the page learns it stopped. */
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
    run: (work) => {
      work().then(settlePromise, (error) => fail(error?.message || String(error)));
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
       *
       * Called before the batch has an id (a Cancel during the start request), it records the intent
       * and lets `follow` send the stop the moment the id exists, rather than doing nothing.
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
        abandoned = true;
        poll?.stop();
        settle({ status: "detached" });
      },
      isAbandoned: () => abandoned,
    },
  };
}

/**
 * What a page needs in order to start drawing: the batch's id, its total, whether it's still going,
 * and the cards it's counting.
 */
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
function counts(snapshot) {
  const ok = Number(snapshot.done) || 0;
  const failed = Number(snapshot.failed) || 0;
  return {
    status: snapshot.cancelled ? "cancelled" : "done",
    ok,
    failed,
    // The clips this batch wrote, as { link, savedAs, savedAt }. The page keeps these on its cards so
    // a reload — or a second tab — can show them as downloaded and leave them out of the next batch.
    // They come from the snapshot's own cards, the one place the server's chosen filename (with its
    // `_2` de-dup suffixes) is visible to the page.
    saved: savedMarks(snapshot),
    // The clips a *finished* batch tried and did not write, as full cards. A done batch attempted
    // every clip it was given, so a card that came back without `savedAs` is one that failed — and
    // the card carries the link, url and metadata the page needs to offer them again. A cancelled
    // batch is left out: its un-saved clips may simply never have been reached, so calling them
    // "failed" and re-offering them would be wrong.
    ...(snapshot.cancelled ? {} : { failedCards: failedCards(snapshot) }),
    // Only a batch that never ran carries this — the output folder couldn't be created. The counts
    // alone would read as "every clip failed for its own reason", which is a much less useful thing
    // to tell someone than the one thing they can go and fix.
    ...(snapshot.error ? { message: String(snapshot.error) } : {}),
  };
}

/** The clips a snapshot reports as written, keyed by link for the page to stamp its own cards with. */
function savedMarks(snapshot) {
  if (!Array.isArray(snapshot.clips)) return [];
  return snapshot.clips
    .filter((card) => card.savedAs && card.link)
    .map((card) => ({ link: card.link, savedAs: card.savedAs, savedAt: card.savedAt ?? "" }));
}

/**
 * The clips a finished batch tried and did not write, as the snapshot's own cards.
 *
 * Only a *finished* batch is read this way: it attempted every clip, so a card with no `savedAs` is
 * a failure. The card is handed back whole (not just its link) because the page rebuilds a retryable
 * clip from it — the signed `url` and the metadata are what let a retry skip re-scraping the clip page.
 */
function failedCards(snapshot) {
  if (!Array.isArray(snapshot.clips)) return [];
  return snapshot.clips.filter((card) => card.link && !card.savedAs);
}

/**
 * Splits a finished batch's failed cards against the current grid into clips worth retrying and clips
 * that can never succeed.
 *
 * A card whose grid clip is marked `linkFailed` — Medal refused its link outright, the one failure
 * the link walk treats as permanent — is a guaranteed second failure, so it's counted separately
 * rather than offered again. Everything else (a dropped connection, a CDN hiccup, a clip the grid has
 * since dropped) is retryable.
 *
 * The grid clip is returned where it exists, so a successful retry is stamped back onto the card the
 * user is looking at; where the grid has moved on, the card is rebuilt from the snapshot instead.
 */
export function partitionFailed(clips, cards) {
  const byKey = new Map();
  for (const clip of clips) {
    const key = clipKey(clip.link);
    if (key && !byKey.has(key)) byKey.set(key, clip);
  }

  const retryable = [];
  let permanent = 0;
  for (const card of cards) {
    const clip = byKey.get(clipKey(card.link));
    if (clip?.linkFailed) {
      permanent += 1;
      continue;
    }
    retryable.push(clip ?? clipFromCard(card));
  }
  return { retryable, permanent };
}

/**
 * The caption under the progress bar. `active` is the clips in flight right now; naming the first
 * keeps the line from flickering as clips start and stop.
 *
 * `file`, not `name`: a clip that has just started carries both the raw title (`name`) and the saved
 * filename (`file`, always ending `.mp4`), but one that's reporting bytes carries only `file`.
 * Preferring the title therefore makes the caption change the moment bytes start flowing — the
 * filename is what the clip is actually saved as, and it's the one field present on every entry.
 */
export function progressLabel(finished, total, active) {
  return active.length
    ? `Downloading ${finished}/${total} — ${active[0].file || active[0].name}`
    : `Downloaded ${finished}/${total}`;
}

/**
 * Turns the selected clips into the compact per-clip records the /download route expects.
 *
 * `title`, `game`, `username` and `thumbnail` are not used by the download itself — the server only
 * needs the link and a filename. They're sent because the job echoes them back in its snapshot (see
 * `cardFor` in src/jobs/download-jobs.js), which is what lets a tab that joined mid-batch draw the
 * cards the progress bar is counting instead of a bar with nothing under it. Without them a mirrored
 * grid would be a list of blank tiles.
 */
function buildDownloadEntries(clips) {
  return clips.map((clip) => ({
    url: clip.url || "",
    // The server sanitises this, appends .mp4, and de-duplicates within the batch.
    name: makeFilename(clip),
    date: clip.date,
    size: clip.sizeBytes || 0,
    link: clip.link || "",
    title: clip.title || "",
    game: clip.game || "",
    username: clip.username || "",
    thumbnail: clip.thumbnail || "",
  }));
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
 * started one (see `restoreCollection`).
 */
export function clipFromCard(card) {
  return {
    title: card.title ?? "",
    name: card.name ?? "",
    game: card.game ?? "",
    username: card.username ?? "",
    thumbnail: card.thumbnail ?? "",
    link: card.link ?? "",
    url: card.url ?? "",
    date: card.date ?? null,
    sizeBytes: card.size ?? 0,
    // A card that came back with a size has already been asked; a card with none is still open, which
    // is what keeps the summary's "+" meaning something real rather than being permanently on.
    sizeProbed: card.probed === true || (card.size ?? 0) > 0,
    linkFailed: card.linkFailed === true,
    ...(card.linkFailed && card.linkFailedAt ? { linkFailedAt: card.linkFailedAt } : {}),
    // The file this clip was saved as, and when — present only on a clip a save has written. They
    // come back because "already downloaded" is a fact about the past that nothing on the page can
    // re-derive: the name depends on the template the save used, not the one showing now.
    ...(card.savedAs ? { savedAs: card.savedAs, savedAt: card.savedAt ?? "" } : {}),
    // A save job's work list is by definition the clips the user chose, so a card from one is always
    // selected — those cards carry no `selected` field. A stored collection card does, and it's the
    // user's own ticking that has to come back.
    selected: card.selected !== false,
  };
}

/**
 * Ask the server for the sizes of many clips at once, calling `onSize(clip, bytes)` as each one
 * resolves.
 *
 * The browser will only hold a few HTTP/1.1 connections to us, so probing the CDN one clip at a
 * time from here crawls — and each probe pays for a browser→server→CDN round trip on top of that.
 * The server fans the probes out many-wide straight to the CDN and streams the answers back, which is
 * roughly ten times faster on a full profile.
 *
 * Resolves when every clip has been answered (0 = unknown), or early if `signal` aborts.
 */
export async function probeSizes(clips, onSize, signal) {
  const withUrl = clips.filter((clip) => clip.url);
  if (!withUrl.length) return;

  // Anything still unanswered when we finish gets reported as 0. The summary only drops its
  // trailing "+" once every clip has been probed, so a clip we never hear about would hang
  // the total open forever.
  const unanswered = new Set(withUrl);
  const answer = (clip, bytes) => {
    if (!unanswered.delete(clip)) return;
    onSize(clip, bytes);
  };
  const flushUnanswered = () => {
    for (const clip of unanswered) onSize(clip, 0);
    unanswered.clear();
  };

  let response;
  try {
    response = await fetch("/sizes", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ urls: withUrl.map((clip) => clip.url) }),
      signal,
    });
  } catch {
    flushUnanswered(); // Server went away; report everything as unknown.
    return;
  }
  if (!response.ok || !response.body) {
    flushUnanswered();
    return;
  }

  await readNdjson(response, (result) => {
    const clip = withUrl[result.i];
    if (clip) answer(clip, Number(result.bytes) || 0);
  });
  flushUnanswered();
}
