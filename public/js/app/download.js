// Getting videos from the server and saving them to disk.
//
// The server downloads each selected clip straight into its output folder (see POST /download),
// streaming to disk so neither the page nor the server ever holds a whole clip in memory. The
// response is a stream of NDJSON progress events — one per clip as it starts, advances, finishes,
// or fails — which the page renders as live per-clip progress. Because the response is a normal
// fetch we can read, a clip that fails is reported and skipped rather than killing the batch, and
// a server-side refusal is shown as a message instead of a half-started browser download.
//
// The batch itself belongs to the server, not to this fetch: closing the connection only detaches
// the viewer. Only one batch runs at a time, so a second tab that asks to save is refused — its
// clips are not added to the batch in flight, and the page says so rather than reporting that
// tab's clips were saved.

import { makeFilename } from "../lib/filename.js";
import { createJobStream } from "../lib/job-stream.js";
import { readNdjson } from "../lib/ndjson.js";

/**
 * Asks the server to download the given clips into its output folder, reporting progress as it
 * streams back.
 *
 * Returns a handle:
 *   `promise` resolves once the whole batch is over:
 *     { status: "done", ok, failed }        — every clip was attempted; `ok`/`failed` are counts.
 *     { status: "error", message }          — the server refused before any clip ran; show `message`.
 *     { status: "busy" }                    — another batch is already running; these clips were
 *                                             not saved, so say so rather than reporting counts.
 *     { status: "cancelled", ok, failed }   — the user hit Cancel part way through.
 *   `ready` resolves as soon as the server answers, with { status, job, total, running } — the job
 *     id is what lets the page stop this exact batch on the server, so it has to be captured the
 *     moment it's known rather than when the batch ends.
 *   `cancel` stops the batch on the server — not just this view of it — so a clip that was
 *     mid-write is discarded rather than left to finish for nobody.
 *
 * `onEvent(event)` is called for each stream line (`status` of "snapshot" | "start" | "progress" |
 * "done" | "error" | "batch"), so the caller can drive a progress bar.
 */
export function startDownload(clips, { onEvent } = {}) {
  const view = createJobStream({ path: "/download", onEvent });
  const counts = { ok: 0, failed: 0, total: 0, running: true, cancelled: false };

  // The opening snapshot seeds the totals, so a viewer that joined halfway through still reports
  // the whole batch.
  const record = (event) => {
    applyEvent(event, counts);
    // The first line is the snapshot, and it's the earliest point at which the job's id and total
    // are known — which is when a caller can start drawing and store the id. `running` tells a
    // caller that came back to a finished job to skip the progress UI: the stream ends a line
    // later, so drawing a bar for it would only be a flash.
    view.attached({ total: counts.total, running: counts.running, clips: counts.clips });
  };

  /** Folds the stream to the end and reports the batch's outcome. */
  const follow = async (response) => {
    await view.read(response, record);

    // The server's own summary line is the last word: it counts what the job did, not what this
    // viewer happened to see. Only when it never arrives (a dropped connection, an abort) does
    // this view fall back to its own tally.
    if (counts.batch) return counts.batch;
    if (view.controller.signal.aborted) return view.cancelled({ ok: counts.ok, failed: counts.failed });
    return { status: "done", ok: counts.ok, failed: counts.failed };
  };

  view.run(async () => {
    let response;
    try {
      response = await fetch("/download", {
        method: "post",
        headers: {
          "content-type": "application/json",
          // Tell the server our UTC offset (minutes, getTimezoneOffset's sign) so it stamps the
          // batch folder with our wall-clock time even when the server itself runs in UTC.
          "x-badge-tz": String(new Date().getTimezoneOffset()),
        },
        body: JSON.stringify(buildDownloadEntries(clips)),
        signal: view.controller.signal,
      });
    } catch (error) {
      if (error.name === "AbortError") return view.cancelled({ ok: counts.ok, failed: counts.failed });
      return view.fail(error?.message || "Couldn't reach the server.");
    }

    // A batch is already running — another tab's, or one this page lost by reloading. Its clips are
    // not ours, and only one save runs at a time (they share the one CDN socket pool), so this
    // request is refused rather than started.
    //
    // Watching the other batch from here would be a lie: the page would report "Saved N clips" from
    // a stream that counts *that* batch, while the clips the user actually ticked were never
    // fetched. Report it as busy and let the user wait for the first one to finish.
    if (response.status === 409) return view.busy();

    if (!response.ok || !response.body) {
      const message = await response.text().catch(() => "");
      return view.fail(message || "The server refused the download.");
    }
    return follow(response);
  });

  return view.handle;
}

/**
 * Attaches to whichever batch the server is running, without starting one.
 *
 * This is how a page comes back to a save it lost by reloading: the batch has been running on the
 * server's clock the whole time, so the page re-attaches, is redrawn from the snapshot, and carries
 * on reporting progress. The page is a *viewer* of that batch, not its owner — it must not cancel
 * it when it goes away again (see the departure handlers in main.js).
 *
 * Same handle shape as `startDownload`, with one extra `ready` status:
 *   `{ status: "idle" }` — nothing is running, which is the normal case and not an error.
 *   `{ status: "attached", job, total, running }` — there's a batch, and `promise` follows it.
 */
export function watchRunningDownload({ onEvent } = {}) {
  const view = createJobStream({ path: "/download", onEvent });
  const counts = { ok: 0, failed: 0, total: 0, running: true, cancelled: false };

  view.run(async () => {
    let response;
    try {
      response = await view.open();
    } catch {
      return view.idle();
    }
    // 404 is the documented answer to "is anything running?" when nothing is, and a stream we can't
    // read is treated the same way: the page falls back to an idle load rather than an error.
    if (response.status === 404 || !response.ok || !response.body) return view.idle();

    await view.read(response, (event) => {
      applyEvent(event, counts);
      view.attached({ total: counts.total, running: counts.running, clips: counts.clips });
    });

    return counts.batch ?? { status: "done", ok: counts.ok, failed: counts.failed };
  });

  return view.handle;
}

/**
 * The caption under the progress bar. `active` is the clips in flight right now; naming the first
 * keeps the line from flickering as clips start and stop.
 *
 * `file`, not `name`: a `start` line carries both the raw title (`name`) and the saved filename
 * (`file`, always ending `.mp4`), but the `progress` lines that follow carry only `file`. Preferring
 * the title therefore makes the caption change the moment bytes start flowing — the filename is
 * what the clip is actually saved as, and it's the one field present on every line.
 */
export function progressLabel(finished, total, active) {
  return active.length
    ? `Downloading ${finished}/${total} — ${active[0].file || active[0].name}`
    : `Downloaded ${finished}/${total}`;
}

/**
 * Folds one stream line into `counts`. The opening snapshot seeds the totals, so a viewer that
 * joined halfway through still reports the whole batch.
 */
export function applyEvent(event, counts) {
  switch (event.status) {
    case "snapshot":
      counts.total = Number(event.total) || 0;
      counts.ok = Number(event.done) || 0;
      counts.failed = Number(event.failed) || 0;
      counts.cancelled = Boolean(event.cancelled);
      // The job may already be over — a page that comes back to a finished batch must not lock
      // itself around a stream that ends one line later.
      counts.running = event.running !== false;
      // The batch's own cards, so a viewer that joined late can draw what the bar is counting.
      counts.clips = Array.isArray(event.clips) ? event.clips : [];
      break;
    case "done":
      counts.ok += 1;
      break;
    case "error":
      counts.failed += 1;
      break;
    case "batch":
      counts.batch = {
        status: event.cancelled ? "cancelled" : "done",
        ok: Number(event.ok) || 0,
        failed: Number(event.failed) || 0,
        // Only a batch that never ran carries this — the output folder couldn't be created. The
        // counts alone would read as "every clip failed for its own reason", which is a much less
        // useful thing to tell someone than the one thing they can go and fix.
        ...(event.error ? { message: String(event.error) } : {}),
      };
      break;
  }
}

/**
 * Turns the selected clips into the compact per-clip records the /download route expects.
 *
 * `title`, `game`, `username` and `thumbnail` are not used by the download itself — the server only
 * needs the link and a filename. They're sent because the job echoes them back in its snapshot (see
 * `cardFor` in src/jobs/download-jobs.js), which is what lets a tab that joined mid-batch draw the
 * cards the progress bar is counting instead of a bar with nothing under it. Without them a
 * mirrored grid would be a list of blank tiles.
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
 * claim a probe this page never started, and `linkWaiting` would claim a link pass that doesn't exist —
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
 * The server fans the probes out many-wide straight to the CDN and streams the answers back, which
 * is roughly ten times faster on a full profile.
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
