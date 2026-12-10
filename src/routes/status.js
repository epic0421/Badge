// GET /status  ->  a server-sent-events stream announcing which save to look at.
//
// One line per change, plus the current state the moment a page connects:
//
//   data: {"running":true}     a save is running — attach with a bare GET /download
//   data: {"running":false}    nothing is
//
// This is a doorbell, not a job endpoint: it never carries clip data, and it deliberately doesn't
// reuse the ndjson the job streams use. A page that hears the bell goes and asks `GET /download`,
// which is where the snapshot, the live events and the closing summary are actually defined — so
// there's no second copy of that protocol to keep in step.
//
// Why the page can't just poll: a tab that's already open and idle has no reason to look at the
// server, and nothing about its own state changes when another tab starts a batch. See
// ../jobs/status.js for the channel this hands its responses to.

import { sendError } from "../http/helpers.js";
import { MAX_STATUS_CLIENTS } from "../jobs/status.js";
import { statusChannel } from "../jobs/download-jobs.js";

/**
 * Handles `GET /status`. The response is left open; the channel owns it from here and drops it when
 * the client hangs up.
 *
 * `text/event-stream` rather than ndjson because `EventSource` reconnects on its own. This is the
 * channel that tells a page about work it would otherwise never notice, so a connection that dies
 * during a proxy restart has to come back without the page doing anything.
 */
export function handleStatus(request, response) {
  if (statusChannel.clientCount() >= MAX_STATUS_CLIENTS) {
    // A browser holds exactly one of these per tab, so the limit can only be reached by a client
    // that isn't one. 503 rather than 429 because the browser's own reconnect logic backs off on
    // 5xx and gives up on 4xx — and a page that lost its doorbell should keep trying.
    return sendError(response, 503, "Too many status listeners.");
  }

  response.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    // A cached or buffered status stream is the opposite of the point: the whole value is that the
    // line arrives the moment the batch does. `x-accel-buffering` is nginx's, for the installs
    // behind one.
    "cache-control": "no-store",
    connection: "keep-alive",
    "x-accel-buffering": "no",
  });
  statusChannel.subscribe(response);
}
