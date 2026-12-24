// @ts-check
// GET /filename-settings  ->  the stored settings
// PUT /filename-settings  ->  replace them, and answer with what's now stored
//
// The Settings drawer's whole state, on the server rather than in one browser's `localStorage`. That
// is what makes a second tab, a second browser and a server restart all show the same names — and
// what lets a batch that outlives its tab be named by the settings the user actually chose, since
// the drawer's preview and the batch's writer read the same one object.
//
// `PUT` rather than `POST` because it replaces the whole thing: there's no merging parts, and no
// useful way to ask for part of a template. That also makes the write idempotent, which matters
// because the page sends it on a debounce and a second tab may send the same thing a moment later.
//
// The rules for what a valid object is live in ../../shared/filename.js, next to the code that turns
// an object into a name — so the panel can't offer something the server would refuse. This file owns
// only the HTTP shape.

import { readJsonBody, sendError, sendJson, BodyTooLargeError } from "../http/helpers.js";
import { filenameSettings } from "../settings/filename-settings.js";

/**
 * The ceiling on the settings body, in bytes.
 *
 * The object is five part names twice over and a format key — a few hundred bytes with generous
 * whitespace. Four kilobytes is room for someone to hand-write it with newlines and still be nowhere
 * near the cap, and small enough that a scripted client can't make the server hold anything
 * meaningful. Over the cap the write is refused rather than truncated: half a template is worse than
 * none, because the panel would show a name the files don't have.
 */
export const MAX_BODY_BYTES = 4096;

/**
 * Handles `GET /filename-settings`. Always `200`, always a complete object: a page that got nothing
 * back would have to invent defaults of its own, and a default stated in two places is a default that
 * eventually differs.
 *
 * @param {import("node:http").IncomingMessage} _request
 * @param {import("node:http").ServerResponse} response
 */
export async function handleFilenameSettingsStatus(_request, response) {
  sendJson(response, filenameSettings.get());
}

/**
 * Handles `PUT /filename-settings`.
 *
 * The body is the whole settings object. Anything invalid is a `400` naming the field that's wrong,
 * and the stored settings are left exactly as they were — so the page can put its panel back to what
 * the server still holds and say so. Invalid bodies are a `400`; a disk write failure is a `500`.
 * On success the reply *is* the stored settings, which is what lets the page adopt the server's
 * answer rather than trusting what it sent.
 *
 * @param {import("node:http").IncomingMessage} request
 * @param {import("node:http").ServerResponse} response
 */
export async function handleFilenameSettings(request, response) {
  let body;
  try {
    body = await readJsonBody(request, { maxBytes: MAX_BODY_BYTES });
  } catch (error) {
    if (error instanceof BodyTooLargeError) {
      return sendError(response, 413, "That's too much to be a filename template.");
    }
    throw error;
  }

  if (body === null || body === undefined) {
    return sendError(response, 400, 'Expected a JSON body like {"order":[…],"enabled":[…],"dateFormat":"iso"}.');
  }

  const result = filenameSettings.set(body);
  if (!result.ok) return sendError(response, result.status, result.message);

  // The settings back rather than `{ ok: true }`: echoing the stored object is the only answer that
  // can't disagree with the next `GET`.
  return sendJson(response, result.settings);
}
