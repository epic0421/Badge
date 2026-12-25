// @ts-check

import { readJsonBody, sendError, sendJson, BodyTooLargeError } from "../http/helpers.js";
import { filenameSettings } from "../settings/filename-settings.js";

/** Maximum settings request body in bytes. */
export const MAX_BODY_BYTES = 4096;

/**
 * Return the complete stored settings.
 *
 * @param {import("node:http").IncomingMessage} _request
 * @param {import("node:http").ServerResponse} response
 */
export async function handleFilenameSettingsStatus(_request, response) {
  sendJson(response, filenameSettings.get());
}

/**
 * Replace and persist the complete settings object.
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

  return sendJson(response, result.settings);
}
