// POST /download  [ "https://medal.tv/clips/…", ... ]  ->  202 with the job's id.
// GET  /download[?job=…]                                 ->  one JSON snapshot of the batch.
// DELETE /download?job=…                                  ->  stop a save the page can no longer reach.
//
// The browser POSTs only the *links* of the clips it selected. The server already holds every clip
// in its queue (see ../queue/store.js), so it reads each clip's url, size and the fields a file's
// name is built from straight from the stored card — the page sends a few hundred bytes instead of a
// copy of the grid, and a batch can be started by a tab that never held the clips. The server then
// downloads each one straight into its output folder (OUTPUT_DIR) as its own .mp4, streaming to disk
// so memory stays flat no matter how big the batch is. The POST does not wait for the batch and does
// not stream it: it answers `202` with the job's id, and the page asks how it's going by polling
// `GET /download`.
//
//   GET /download -> { job, total, done, failed, cancelled, running, active: [ … ], clips: [ … ] }
//
// `active` names the clips being fetched right now (with their byte counts) and `clips` is the
// batch's work list — the stored cards the server resolved from those links — so a page that never
// saw the save begin can draw the cards the progress bar is counting. A clip that fails is counted
// and skipped rather than ending the batch, so one dead link doesn't cost the user the other
// ninety-nine.
//
// What the route owns is the *answer*, not the work: the batch itself lives in
// `src/jobs/download-jobs.js`, on the server's clock. Nothing is watching the page — a reload, a
// navigation, a phone locking simply means the next question goes unanswered for a while. That's
// what lets a page come back to a save that's still running and pick the progress up where it left
// off.
//
// Each saved file's modified time is set to the clip's original date, so the file on disk reflects
// when the clip was recorded rather than when it was downloaded.

import { readRequestBody, sendError, sendJson, resolveJobParam, BodyTooLargeError } from "../http/helpers.js";
import { MAX_URL_CHARS } from "../queue/cards.js";
import { queueStore, MAX_CARDS } from "../queue/store.js";
import { isAllowedVideoUrl } from "../cdn/client.js";
import { isValidTimeZone } from "../../shared/timezone.js";
import { cancelJob, findJob, runningJob, snapshotPayload, startJob } from "../jobs/download-jobs.js";

// A save is a subset of the grid, so the largest batch the page can build is the largest grid it
// can hold. The body is only links now, so the widest one the store will keep is a link, capped at
// `MAX_URL_CHARS` characters — and a link is a url, which is ASCII, so the character cap and the byte
// cap agree. The number is still far above what a real batch measures (a few tens of bytes a clip),
// and a body this big is refused before anything is resolved.
const MAX_BODY_BYTES = MAX_CARDS * MAX_URL_CHARS;
// Job ids are hex from crypto.randomBytes; anything else is a typo or a probe, not a job.
const JOB_ID = /^[0-9a-f]{24}$/;
// Wording for the shared job-id resolver; the profile route uses the same shape with its own noun.
const JOB_PARAM = {
  find: findJob,
  running: runningJob,
  pattern: JOB_ID,
  noun: "download",
  // "Is anything running?" answered by a page that asks on a timer. It's a `200` carrying `idle`,
  // not a `404`: nothing has gone missing, and a 404 on every tick is a console error in every open
  // tab. A `GET` that *named* a job still 404s, because that one really has failed.
  idle: () => ({ idle: true, running: false }),
};

/**
 * Handles `POST /download`. The body is the JSON array of the selected clips' links. Each clip is
 * written to `OUTPUT_DIR` under a unique, traversal-safe filename and its modified time is set to the
 * clip's original date.
 *
 * The reply is `202` with the job's id, not the batch: the save outlives this request, and the page
 * follows it with `GET /download` — the same reply a page that came back to the batch gets, so the
 * one that started it and one that finds it later are drawn the same way. If a batch is already
 * running, the caller is refused rather than handed a second job.
 */
export async function handleDownload(request, response) {
  let links;
  try {
    links = await readLinkPayload(request);
  } catch (error) {
    if (error instanceof BodyTooLargeError) return sendError(response, 400, "Request body was too large.");
    if (error instanceof LinkPayloadError) return sendError(response, 400, error.message);
    throw error;
  }

  if (links.length === 0) {
    sendError(response, 400, "No clips selected.");
    return;
  }

  // A batch is one request and one answer, so one unusable entry refuses the whole thing — and it has
  // to be refused *here*, with its position, rather than three lines further on. A link is read as
  // text and nothing else: anything else used to throw inside the batch and answer 500 with a
  // sentence about `replace` that told the page nothing it could fix.
  const malformed = links.findIndex((link) => typeof link !== "string");
  if (malformed >= 0) {
    sendError(response, 400, `Clip ${malformed + 1} of this batch isn't a link — expected a Medal clip url like "https://medal.tv/clips/…".`);
    return;
  }

  // Everything the batch needs beyond the link comes from the queue, which is the server's own copy
  // of the grid. A link the queue no longer holds means this page's grid is stale — another tab
  // cleared or removed the clip — so the whole request is refused rather than quietly saving fewer
  // clips than the user ticked. Saving some of them would report "Saved 4 clips" for a press that
  // asked for six, and the batch's own total is what its progress bar counts against.
  const { cards, missing } = queueStore.downloadCards(links);
  if (missing.length) {
    const named = missing.slice(0, 3).join(", ");
    const more = missing.length > 3 ? `, and ${missing.length - 3} more` : "";
    sendError(
      response,
      400,
      `${missing.length} of the clips you asked for ${missing.length === 1 ? "is" : "are"} no longer in the queue (${named}${more}). Reload to see what's there now.`,
    );
    return;
  }

  // A url that is *present* but off-limits is hostile or corrupt data, so the whole request is refused
  // before anything is fetched. A url that is *absent* is not: it's the normal state of a clip Medal
  // disguises (see `needsUrl` in ../medal/records.js), and the batch looks those up itself (see
  // `recoverUrl` in ../jobs/download-jobs.js). Refusing the batch for one of those would cost the user
  // every clip they selected over one link we hadn't got to yet.
  const invalid = cards.find((card) => card.url && !isAllowedVideoUrl(card.url));
  if (invalid) {
    sendError(response, 400, `Refusing to fetch a URL that is not an allowed Medal video URL: ${invalid.url}`);
    return;
  }

  const { ok, job, reason } = startJob(cards, readTimeZone(request));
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

  // 202 rather than 200 because the work is only queued at this point — nothing has been fetched.
  // The body is the job's own snapshot, in the shape `GET /download` answers with, so the page that
  // started a batch and a page that comes back to it are drawn from the same thing and the page
  // doesn't have to make a second request before it can show a progress bar.
  sendJson(response, snapshotPayload(job), 202);
}

/**
 * Handles `GET /download` — the way back to a batch the page didn't start, or started and lost by
 * reloading. With `?job=`, it's that batch (running or finished, while it's still remembered);
 * without, it's whichever batch is running right now. Either way the reply is the same snapshot
 * `POST /download` gave, so a page can redraw a save it never saw begin.
 */
export async function handleDownloadStatus(request, response, url) {
  const job = resolveJobParam(url, response, JOB_PARAM);
  if (!job) return;

  // 200, not the POST's 202: this request asks a question and gets the whole answer back, so there
  // is nothing "accepted, work still pending" about it. The body is the same snapshot the POST gave,
  // which is what lets a page that started a batch and one that came back to it be drawn the same.
  //
  // `?seen=N` says how many cards the caller already holds, and while the batch runs only the rest
  // come back — which, for a page that attached and got the whole work list, is none of them. It's
  // an optimisation and nothing else: leave it off and the reply carries the full list, which is
  // what a page that lost its grid has to send. A finished batch ignores it and sends everything.
  const raw = Number(url?.searchParams?.get("seen"));
  sendJson(response, snapshotPayload(job, Number.isInteger(raw) && raw > 0 ? raw : 0));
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
 * Reads the browser's IANA zone name from the `x-badge-tz` header, so both the file names' date and
 * time and the batch folder's stamp are in the user's wall-clock time even when this server runs in
 * another zone. `Intl` supplies the name (`resolvedOptions().timeZone`), so it carries daylight
 * saving — which a UTC offset in minutes could not, since one offset is a fact about one moment
 * rather than about a place.
 *
 * Three answers, and they're deliberately different:
 *   - a name this runtime recognises — that zone;
 *   - a header that isn't a name (`480`, `UTC+8`, a probe) — `UTC`, because the client tried to say
 *     something and said it wrongly, so guessing its zone from the server's clock would be a guess
 *     about a place nobody named;
 *   - no header at all — null, meaning "the server's own zone", which is what a scripted client that
 *     has no opinion about zones gets.
 */
function readTimeZone(request) {
  const raw = request.headers?.["x-badge-tz"];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (value === undefined || value === "") return null;
  return isValidTimeZone(value) ? value.trim() : "UTC";
}

/**
 * Reads the array of selected clip links from the request body.
 *
 * A raw JSON body only. A `application/x-www-form-urlencoded` `data=<json>` encoding must not be
 * added back: a form post is the one cross-site request a page on another website can send without a
 * CORS preflight, and the gate in ../http/access.js requires `content-type: application/json` anyway,
 * so such a fallback would be unreachable from a browser and reachable only from an attacker.
 *
 * The body is read here rather than through `readJsonBody` because that helper answers `null` for
 * three different things — a body that never arrived, a body that isn't JSON, and a body it was asked
 * to reject — and this route has to tell the first two apart from the third: a body that isn't JSON
 * gets the sentence about the JSON, and only a body that *is* JSON and holds nothing gets the one
 * about there being nothing selected.
 */
async function readLinkPayload(request) {
  let text;
  try {
    text = await readRequestBody(request, MAX_BODY_BYTES);
  } catch (error) {
    if (error instanceof BodyTooLargeError) throw error;
    // A body that never arrived, or died part way through: there's nothing here to read a batch out
    // of, and "not valid JSON" is the closest true thing to say about it.
    throw new LinkPayloadError("Request body was not valid JSON.");
  }

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new LinkPayloadError("Request body was not valid JSON.");
  }

  // A body that is JSON but isn't a list is answered the way an empty selection always has been. It
  // isn't the same thing, but it's a scripted client rather than the page — which only ever sends an
  // array — and the answer it gets costs it nothing either way.
  return Array.isArray(parsed) ? parsed : [];
}

/** A body that parsed but can't be a batch, with the sentence the caller should answer it with. */
class LinkPayloadError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = "LinkPayloadError";
  }
}
