// @ts-check
// GET /healthz -> { "status": "ok" }
//
// A liveness probe: the one endpoint that answers "is this process up and accepting requests?" and
// nothing else. Docker's HEALTHCHECK calls it; nothing in the page does.
//
// It is deliberately unauthenticated — server.js exempts it from all three things that guard every
// other path: the Host allow-list, the cross-site gate, and the rate limiter. The first two exist to
// stop a *browser* driving the server from somewhere the user didn't aim it, which is not what a
// container runtime is. Requiring a probe to send a Host that's on the allow-list would mean every
// install that changes PORT or BIND_ADDRESS also has to edit ALLOWED_HOSTS — and a healthcheck that
// quietly fails because of a hostname is worse than no healthcheck, because the container gets
// restarted forever for no reason. The rate-limiter exemption is the same argument one step on: a
// monitor polling on a timer must not be throttled into making a healthy container look sick.
//
// That exemption is safe only because of what this handler reports. It answers a fixed sentence and
// nothing derived from the request: no queue, no paths, no version, no configuration. So reaching it
// tells a stranger nothing the page doesn't already show them, and it can't be made to write. Keep it
// that way — the moment this endpoint reports a file path, a count, or anything the caller influenced,
// it stops being safe to leave open.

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
