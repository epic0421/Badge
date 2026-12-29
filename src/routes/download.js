// @ts-check

import { readRequestBody, sendError, sendJson, resolveJobParam, BodyTooLargeError, JOB_ID, idleSnapshot, STOPPING_MESSAGE } from "../http/helpers.js";
import { MAX_URL_CHARS } from "../queue/cards.js";
import { queueStore, MAX_CARDS } from "../queue/store.js";
import { isAllowedVideoUrl } from "../cdn/client.js";
import { isValidTimeZone } from "../../shared/timezone.js";
import { clipIdFrom, clipKey, medalPageUrl } from "../../shared/medal-links.js";
import { cancelJob, findJob, runningJob, snapshotPayload, startJob } from "../jobs/download-jobs.js";

export const MAX_BODY_BYTES = MAX_CARDS * MAX_URL_CHARS;

const JOB_PARAM = {
  find: findJob,
  running: runningJob,
  pattern: JOB_ID,
  noun: "download",
  idle: idleSnapshot,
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
/**
 * @param {import("node:http").IncomingMessage} request
 * @param {import("node:http").ServerResponse} response
 */
export async function handleDownload(request, response) {
  let links;
  try {
    links = await readLinkPayload(request);
  } catch (error) {
    if (error instanceof BodyTooLargeError) return sendError(response, 413, "Request body was too large.");
    if (error instanceof LinkPayloadError) return sendError(response, 400, error.message);
    throw error;
  }

  if (links.length === 0) {
    sendError(response, 400, "No clips selected.");
    return;
  }

  const malformed = links.findIndex((link) => typeof link !== "string");
  if (malformed >= 0) {
    sendError(response, 400, `Clip ${malformed + 1} of this batch isn't a link — expected a Medal clip url like "https://medal.tv/clips/…".`);
    return;
  }

  const invalid = links.findIndex((link) => !medalPageUrl(link) || !clipIdFrom(link));
  if (invalid >= 0) {
    sendError(response, 400, `Clip ${invalid + 1} of this batch isn't a Medal clip link — expected a url containing /clips/<id>.`);
    return;
  }

  if (links.length > MAX_CARDS) {
    sendError(response, 413, `No more than ${MAX_CARDS} clips can be downloaded in one batch.`);
    return;
  }

  const seen = new Set();
  const duplicate = links.findIndex((link) => {
    const key = clipKey(link);
    if (seen.has(key)) return true;
    seen.add(key);
    return false;
  });
  if (duplicate >= 0) {
    sendError(response, 400, `Clip ${duplicate + 1} of this batch names the same clip as an earlier entry. Each clip can be downloaded once per batch.`);
    return;
  }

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

  for (const card of cards) {
    if (card.url && !isAllowedVideoUrl(card.url)) card.url = "";
  }

  const started = startJob(cards, readTimeZone(request));
  if (!started.ok) {
    if (started.reason === "stopping") {
      sendError(response, 503, STOPPING_MESSAGE);
      return;
    }
    sendError(response, 409, "A download is already running. Ask for it with GET /download.");
    return;
  }

  sendJson(response, snapshotPayload(started.job), 202);
}

/**
 * Handles `GET /download` — the way back to a batch the page didn't start, or started and lost by
 * reloading. With `?job=`, it's that batch (running or finished, while it's still remembered);
 * without, it's whichever batch is running right now. Either way the reply is the same snapshot
 * `POST /download` gave, so a page can redraw a save it never saw begin.
 */
/**
 * @param {import("node:http").IncomingMessage} _request
 * @param {import("node:http").ServerResponse} response
 * @param {URL} url
 */
export async function handleDownloadStatus(_request, response, url) {
  const job = resolveJobParam(url, response, JOB_PARAM);
  if (!job) return;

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
/**
 * @param {import("node:http").IncomingMessage} _request
 * @param {import("node:http").ServerResponse} response
 * @param {URL} url
 */
export async function handleDownloadCancel(_request, response, url) {
  const job = resolveJobParam(url, response, { ...JOB_PARAM, requireId: true });
  if (!job) return;

  const cancelled = cancelJob(job);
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
 *   - a header that isn't a name (`480`, `UTC+8`, a probe) — `UTC`, because guessing the client's
 *     zone from the server's clock would be a guess about a place nobody named;
 *   - no header at all — null, meaning "the server's own zone", which is what a scripted client that
 *     has no opinion about zones gets.
 */
/** @param {import("node:http").IncomingMessage} request */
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
/** @param {import("node:http").IncomingMessage} request */
async function readLinkPayload(request) {
  let text;
  try {
    text = await readRequestBody(request, MAX_BODY_BYTES);
  } catch (error) {
    if (error instanceof BodyTooLargeError) throw error;
    throw new LinkPayloadError("Request body was not valid JSON.");
  }

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new LinkPayloadError("Request body was not valid JSON.");
  }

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
