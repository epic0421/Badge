// @ts-check

import { readJsonBody, sendError, sendJson } from "../http/helpers.js";

/** Maximum draft text size in UTF-8 bytes. */
export const MAX_DRAFT_BYTES = 1_000_000;

/** Wire-body limit allowing for JSON escaping. */
const MAX_DRAFT_WIRE_BYTES = MAX_DRAFT_BYTES * 6 + 4096;

/** Current draft text. */
let draft = "";

/** Return the current draft. */
export function getDraft() {
  return draft;
}

/** Clear the draft for tests. */
export function resetDraft() {
  draft = "";
}

/**
 * Return the current draft.
 *
 * @param {import("node:http").IncomingMessage} _request
 * @param {import("node:http").ServerResponse} response
 */
export async function handleDraftStatus(_request, response) {
  sendJson(response, { text: draft });
}

/**
 * Replace the draft after validating its type and byte limit.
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
    return sendError(
      response,
      413,
      `That's too much text to remember (${bytes.toLocaleString("en-US")} bytes, over a limit of ${MAX_DRAFT_BYTES.toLocaleString("en-US")}). Fetch it in smaller batches.`,
    );
  }

  draft = body.text;
  return sendJson(response, { ok: true, bytes });
}
