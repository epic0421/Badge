// @ts-check
// GET /draft          -> the links box's text
// PUT /draft {text}   -> replace it
//
// The links box is the one thing on the page that holds text nothing on the server can re-derive: the
// clips come back from the server, but the paste that produced them does not. So the server holds it,
// the same way it holds the queue — one string, in memory, shared by every tab that reaches this
// instance.
//
// In memory, deliberately. A draft is a few lines someone means to paste in a minute, and the cost of
// losing it is retyping them; the cost of persisting it is a second file in the user's data folder and
// the write-and-rescue machinery that goes with it. A server restart empties it; a page reload or a
// new tab does not.
//
// There is no identity, exactly as with the queue: whoever can reach the port is the same person (see
// ../queue/store.js). Two tabs both typing is last-write-wins, and the page is what keeps that
// from being a surprise — it declines to overwrite a box the user is actually in (see `adoptDraft` in
// public/js/app/draft.js).
//
// `PUT` rather than `POST` because it replaces the whole thing: there's no merging, no appending, and
// no way to ask for part of it. That's also what makes the write idempotent, which matters because the
// page sends it on a debounce and again as it's torn down.

import { readJsonBody, sendError, sendJson } from "../http/helpers.js";

/**
 * The ceiling on the draft, in bytes.
 *
 * A paste of a few thousand links is a real thing, so the cap is generous; it exists only so a
 * scripted client can't grow a string the server will hold for the lifetime of the process. Past it
 * the write is refused outright rather than truncated — half a paste is worse than none, because the
 * user can't tell which half.
 */
export const MAX_DRAFT_BYTES = 1_000_000;

/**
 * The ceiling on the *wire* body, which is looser than the ceiling on the text.
 *
 * The body is `{"text":"…"}`, and JSON escaping grows it: a control character becomes `\u0000` (six
 * bytes for one), a newline or quote becomes two. So a draft whose raw text is exactly at the cap can
 * arrive as a body up to six times larger, and the transport guard must let all of that through —
 * otherwise a box the semantic check below would happily accept is refused first, by the generic
 * "body too large" rather than the sentence that says how much to cut. Six is the worst case, not an
 * estimate: it's what `JSON.stringify` emits for a run of control characters.
 */
const MAX_DRAFT_WIRE_BYTES = MAX_DRAFT_BYTES * 6 + 4096;

/** The one draft this instance holds. A module-level string, not a store: there is exactly one. */
let draft = "";

/** The draft, as the page wants it: `{ text }`, and `""` when there's nothing. */
export function getDraft() {
  return draft;
}

/** Test hook: forget the draft. */
export function resetDraft() {
  draft = "";
}

/**
 * Handles `GET /draft`.
 *
 * @param {import("node:http").IncomingMessage} _request
 * @param {import("node:http").ServerResponse} response
 */
export async function handleDraftStatus(_request, response) {
  sendJson(response, { text: draft });
}

/**
 * Handles `PUT /draft`.
 *
 * The body is `{"text":"…"}`. Anything that isn't a string is refused rather than coerced: a page
 * that sent `null` and was told "ok" would believe it had cleared the box when it hadn't.
 *
 * @param {import("node:http").IncomingMessage} request
 * @param {import("node:http").ServerResponse} response
 */
export async function handleDraft(request, response) {
  const body = await readJsonBody(request, { maxBytes: MAX_DRAFT_WIRE_BYTES });
  if (!body || typeof body !== "object" || typeof body.text !== "string") {
    return sendError(response, 400, 'expected a JSON body like {"text":"…"}');
  }

  const bytes = Buffer.byteLength(body.text, "utf8");
  if (bytes > MAX_DRAFT_BYTES) {
    // Named in bytes rather than characters because that's what the cap is, and because the message
    // goes in the page's status line verbatim — someone has to be able to work out how much to cut.
    return sendError(
      response,
      413,
      `That's too much text to remember (${bytes.toLocaleString("en-US")} bytes, over a limit of ${MAX_DRAFT_BYTES.toLocaleString("en-US")}). Fetch it in smaller batches.`,
    );
  }

  draft = body.text;
  // Echoes the length rather than the text: the caller already has the text, and a page that wrote a
  // megabyte doesn't need it handed back. `bytes` is what lets the page say how much it stored.
  return sendJson(response, { ok: true, bytes });
}
