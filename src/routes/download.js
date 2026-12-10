// POST /download  [ { url, name, date, size, link }, ... ]  ->  a stream of per-clip progress.
// GET  /download[?job=…]                                    ->  attach to a running (or finished) job.
// DELETE /download?job=…                                    ->  stop a save the page can no longer reach.
//
// The browser POSTs the clips it selected and the server downloads each one straight into the
// output folder (OUTPUT_DIR) as its own .mp4, streaming to disk so memory stays flat no matter how
// big the batch is. The response is newline-delimited JSON — one line per clip as it starts,
// advances, finishes, or fails — so the page can show live per-clip progress instead of a browser
// download bar. A clip that fails mid-batch is reported and skipped rather than aborting the
// whole request, so one dead link doesn't cost the user the other ninety-nine.
//
// What the route owns is the *conversation*, not the work: the batch itself lives in
// `src/jobs/download-jobs.js`, on the server's clock. Closing this response — a reload, a
// navigation, a phone locking — only detaches a viewer. That's what lets a page come back to a
// save that's still running and pick the progress up where it left off.
//
//   {"status":"snapshot","job":"…","total":2,"done":1,"failed":0,"cancelled":false,"running":true,"active":[…]}
//   {"index":0,"name":"My clip","file":"My clip.mp4","status":"start"}
//   {"index":0,"file":"My clip.mp4","status":"progress","bytes":1048576,"total":43637588}
//   {"index":0,"file":"My clip.mp4","status":"done","bytes":43637588}
//   {"index":1,"file":"Other.mp4","status":"error","error":"CDN responded 403"}
//   {"status":"batch","job":"…","ok":1,"failed":1,"cancelled":false}
//
// Each saved file's modified time is set to the clip's original date, so the file on disk reflects
// when the clip was recorded rather than when it was downloaded.

import { readJsonBody, sendError, sendJson, openNdjsonStream, resolveJobParam, BodyTooLargeError } from "../http/helpers.js";
import { isAllowedVideoUrl } from "../cdn/client.js";
import { attach, cancelJob, findJob, runningJob, startJob } from "../jobs/download-jobs.js";

// A signed CDN url runs ~250 characters, so a few thousand clip records is comfortably under 4MB.
const MAX_BODY_BYTES = 4_000_000;
// Job ids are hex from crypto.randomBytes; anything else is a typo or a probe, not a job.
const JOB_ID = /^[0-9a-f]{24}$/;
// Wording for the shared job-id resolver; the profile route uses the same shape with its own noun.
const JOB_PARAM = { find: findJob, running: runningJob, pattern: JOB_ID, noun: "download" };

/**
 * Handles `POST /download`. The body is the JSON array of clips. Each clip is written to
 * `OUTPUT_DIR` under a unique, traversal-safe filename and its modified time is set to the clip's
 * original date.
 *
 * The reply is the job's event stream, opening with a snapshot of anything already fetched — the
 * same reply `GET /download` gives, so a page that started the batch and a page that came back to
 * it are drawn the same way. If a batch is already running, the caller is pointed at that one with
 * `GET /download` rather than being handed a second job.
 */
export async function handleDownload(request, response) {
  let clips;
  try {
    clips = await readClipPayload(request);
  } catch (error) {
    sendError(response, 400, error instanceof BodyTooLargeError ? "Request body was too large." : "Request body was not valid JSON.");
    return;
  }

  if (!Array.isArray(clips) || clips.length === 0) {
    sendError(response, 400, "No clips selected.");
    return;
  }

  // A url that is *present* but off-limits is hostile or corrupt input, so the whole request is
  // refused before anything is fetched. A url that is *absent* is not: it's the normal state of a
  // clip Medal disguises (see `needsUrl` in ../medal/records.js), and the batch looks those up
  // itself (see `recoverUrl` in ../jobs/download-jobs.js). Refusing the batch for one of those
  // would cost the user every clip they selected over one link we hadn't got to yet.
  const invalid = clips.find((clip) => clip?.url && !isAllowedVideoUrl(clip.url));
  if (invalid) {
    sendError(response, 400, `Refusing to fetch a URL that is not an allowed Medal video URL: ${invalid.url}`);
    return;
  }

  const { ok, job, reason } = startJob(clips, readTzOffset(request));
  if (!ok) {
    // A batch is already in flight, or this server is on its way out. Both are refusals, but a page
    // that shows "a download is already running" during a shutdown sends the user waiting for a
    // batch that was cancelled a moment ago.
    if (reason === "stopping") {
      sendError(response, 503, "This server is stopping. Try again once it has restarted.");
      return;
    }
    sendError(response, 409, "A download is already running. Ask for it with GET /download.");
    return;
  }

  openNdjsonStream(response);
  attach(job, response);
}

/**
 * Handles `GET /download` — the way back to a batch the page didn't start, or started and lost by
 * reloading. With `?job=`, it's that batch (running or finished, while it's still remembered);
 * without, it's whichever batch is running right now. Either way the reply is the same snapshot +
 * live stream `POST /download` gave, so a page can redraw a save it never saw begin.
 */
export async function handleDownloadStatus(request, response, url) {
  const job = resolveJobParam(url, response, JOB_PARAM);
  if (!job) return;

  openNdjsonStream(response);
  attach(job, response);
}

/**
 * Handles `DELETE /download?job=…` — stops a batch that's running on the server's clock, which the
 * page's Cancel button can no longer do by dropping its own connection.
 *
 * A JSON reply rather than the usual plain text because the caller needs the counts: a batch
 * stopped with 12 clips saved and 1 failed has to be reported accurately, and the page may not be
 * attached any more to hear it from the stream.
 */
export async function handleDownloadCancel(request, response, url) {
  // Unlike `GET /download`, a cancel must name the batch: falling back to "whichever is running"
  // would let a stale page stop a save that a different tab started a moment ago.
  const job = resolveJobParam(url, response, { ...JOB_PARAM, requireId: true });
  if (!job) return;

  const cancelled = cancelJob(job);
  // The batch closes out on its own tick, so read the counters now rather than waiting on a stream
  // this caller may not be watching.
  sendJson(response, { job: job.id, cancelled, total: job.total, done: job.done, failed: job.failed });
}

/**
 * Reads the browser's UTC offset (its `getTimezoneOffset()`, in minutes) from the `x-badge-tz`
 * header, so the batch folder can be stamped in the user's wall-clock time even when this server
 * runs in another zone. Absent or non-numeric means "use the server's own time".
 */
function readTzOffset(request) {
  const raw = request.headers?.["x-badge-tz"];
  const value = Array.isArray(raw) ? raw[0] : raw;
  const offset = Number(value);
  return Number.isFinite(offset) ? offset : undefined;
}

/**
 * Reads the selected-clip array from the request body.
 *
 * A raw JSON body only: the `application/x-www-form-urlencoded` `data=<json>` encoding this route
 * used to accept is gone, because a form post is the one cross-site request a page on another
 * website can send without a CORS preflight. The gate in ../http/access.js now requires
 * `content-type: application/json`, so the fallback was unreachable from a browser anyway.
 */
async function readClipPayload(request) {
  const body = await readJsonBody(request, { maxBytes: MAX_BODY_BYTES });
  return body ?? [];
}
