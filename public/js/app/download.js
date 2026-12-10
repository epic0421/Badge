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
// the viewer, so a second tab that asks to save while a batch is running is pointed at the one in
// flight rather than starting a competing batch.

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
    view.attached({ total: counts.total, running: counts.running });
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

    // A batch is already running — another tab's, or one this page lost by reloading. Starting a
    // second would only make both of them slow, so watch the one that exists instead of refusing.
    if (response.status === 409) {
      const existing = await view.open();
      if (existing.status === 404) return view.gone(); // it finished in the gap between the two
      if (!existing.ok || !existing.body) return view.fail("A download is already running.");
      return follow(existing);
    }

    if (!response.ok || !response.body) {
      const message = await response.text().catch(() => "");
      return view.fail(message || "The server refused the download.");
    }
    return follow(response);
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
      };
      break;
  }
}

/** Turns the selected clips into the compact per-clip records the /download route expects. */
function buildDownloadEntries(clips) {
  return clips.map((clip) => ({
    url: clip.url || "",
    // The server sanitises this, appends .mp4, and de-duplicates within the batch.
    name: makeFilename(clip),
    date: clip.date,
    size: clip.sizeBytes || 0,
    link: clip.link || "",
  }));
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
