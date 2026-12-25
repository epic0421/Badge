// @ts-check

import { sendJson } from "../http/helpers.js";

/** The probe's path. Exported so server.js can exempt it from the gates without repeating the string. */
export const HEALTH_PATH = "/healthz";

/** The whole answer. Fixed, so the endpoint can never disclose anything about this install. */
const HEALTHY = { status: "ok" };

/**
 * Answers the probe.
 *
 * `request` and `url` are unused on purpose: a handler that could vary its answer from the request is
 * a handler that can be asked for something it shouldn't reveal. The router calls every handler as
 * `(request, response, url)`, so the response sits in the second slot.
 *
 * @param {import("node:http").IncomingMessage} _request
 * @param {import("node:http").ServerResponse} response
 */
export function handleHealth(_request, response) {
  sendJson(response, HEALTHY);
}
