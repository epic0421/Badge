// @ts-check

import { sendJson } from "../http/helpers.js";

/** The liveness path. */
export const HEALTH_PATH = "/healthz";

const HEALTHY = { status: "ok" };

/**
 * @param {import("node:http").IncomingMessage} _request
 * @param {import("node:http").ServerResponse} response
 */
export function handleHealth(_request, response) {
  sendJson(response, HEALTHY);
}
