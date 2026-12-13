// POST /sizes  { links: [...] }  ->  202 with the job's id.
// GET  /sizes[?job=…][&seen=N]   ->  one JSON snapshot of the pass.
// DELETE /sizes?job=…            ->  stop a pass the page can no longer reach.
//
// The collection's "127 MB" total needs each clip's file size, and Medal's API doesn't report one —
// the only way to get it is to ask the CDN (see ../cdn/size.js). Doing that from the browser is slow:
// the browser will only hold a handful of HTTP/1.1 connections to us, so a 137-clip profile trickles
// through four at a time and each probe pays for a browser→server→CDN round trip. Asking us instead
// lets the probes run many-wide straight to the CDN, which measured ~10x faster on a full profile.
//
// It also runs as a job on the server's clock, like a profile read or a link walk: it keeps going with
// nobody watching, it writes each size into the stored grid as it lands, and the page asks how far
// it's got. A blocking request — which is what `POST /sizes` used to be — threw the whole pass away for
// a tab that reloaded halfway, and the reload started buying the same CDN answers again.
//
//   GET /sizes -> { job, state, running, total, done, sizes: [ { link, size, probed }, … ] }
//
// `sizes` is only what has landed since the caller's last poll (it passes back the `done` it was
// given), so a page that's been watching isn't sent the answers it has already drawn. A page that
// reloaded sends no `seen` and is handed the whole list.
//
// The body is clip *links* rather than CDN urls, and the job reads the urls out of the stored grid.
// That's what lets a reload ask for the whole pass without holding a copy of the grid, and it's why a
// clip the grid has forgotten is skipped rather than probed.

import { readJsonBody, sendError, sendJson, resolveJobParam } from "../http/helpers.js";
import { MAX_CARDS } from "../collection/store.js";
import { cancelSizeJob, findJob, runningJob, snapshotPayload, startSizeJob } from "../jobs/size-jobs.js";

// A pass covers at most the whole grid, so the largest list the page can build is the largest grid
// the store will hold.
const MAX_LINKS_PER_REQUEST = MAX_CARDS;

// Job ids are hex from crypto.randomBytes; anything else is a typo or a probe, not a job.
const JOB_ID = /^[0-9a-f]{24}$/;
// Wording for the shared job-id resolver; the profile, download and link routes use the same shape.
const JOB_PARAM = {
  find: findJob,
  running: runningJob,
  pattern: JOB_ID,
  noun: "size pass",
  idNoun: "pass",
  // See the same field in ./download.js: "is anything running?" is a question with an ordinary
  // empty answer, not a missing resource.
  idle: () => ({ idle: true, running: false }),
};

/**
 * Handles `POST /sizes`. Starts a pass over the clips that still owe a size, or joins the one already
 * running, and answers `202` with the job's id.
 *
 * `links` is optional: without it the pass covers every clip the grid holds that has no size yet,
 * which is what a reload wants. With it, the pass is narrowed to those clips — that's how the page
 * asks about one clip whose link just landed. Either way the links are deduped against what the pass
 * has already queued, so a reload doesn't pay for the same CDN answers twice.
 */
export async function handleSizes(request, response) {
  const body = await readJsonBody(request, {
    validate: (value) =>
      value?.links === undefined || (Array.isArray(value.links) && value.links.every((link) => typeof link === "string")),
  });

  if (!body) {
    sendError(response, 400, 'Expected a JSON body like {"links": ["https://medal.tv/clips/…"]} or {}.');
    return;
  }

  const links = Array.isArray(body.links) ? body.links.map((link) => link.trim()).filter(Boolean) : null;
  if (links && links.length > MAX_LINKS_PER_REQUEST) {
    sendError(response, 400, `too many links (${links.length}) — the limit is ${MAX_LINKS_PER_REQUEST} per request`);
    return;
  }

  const { ok, job, reason, joined, added } = startSizeJob(links);
  if (!ok) {
    // Two different refusals, worth telling apart: one is "this server is going away", the other is
    // "everything you asked about is already sized". A page that shows the first when the truth is the
    // second sends the user retrying into a container that's already stopping.
    if (reason === "stopping") {
      sendError(response, 503, "This server is stopping. Try again once it has restarted.");
      return;
    }
    // Nothing owed is a page with no work to do, which is an ordinary state rather than a failure.
    // It's answered like the `GET` with nothing running — the same `{ idle: true }` — because a page
    // asks this on every load, and a queue that's already sized (or empty) is the common case. As a
    // `400` it logged a console error in every tab, on every reload, forever.
    sendJson(response, { idle: true, running: false });
    return;
  }

  // 202 rather than 200 because the pass is only queued at this point, and the id is the caller's way
  // of asking about it. `joined` is the only thing that lets a page tell "my pass" from "someone
  // else's" when deciding whether it may cancel on the way out.
  sendJson(response, snapshotPayload(job, 0, { joined: Boolean(joined), added }), 202);
}

/**
 * Handles `GET /sizes` — the question a page asks on a timer, and the way back to a pass it started
 * and lost by reloading, or one running in another tab. With `?job=`, it's that pass (running or
 * finished, while it's still remembered); without, it's whichever pass is running.
 *
 * `?seen=N` says how many answers the caller already has, and only the rest come back. It's an
 * optimisation and nothing else: leave it off and the reply is the whole list from the beginning.
 */
export function handleSizesStatus(request, response, url) {
  const job = resolveJobParam(url, response, JOB_PARAM);
  if (!job) return;

  const raw = Number(url?.searchParams?.get("seen"));
  sendJson(response, snapshotPayload(job, Number.isInteger(raw) && raw > 0 ? raw : 0));
}

/**
 * Handles `DELETE /sizes?job=…` — stops a pass running on the server's clock, which the page's Cancel
 * button can no longer do by dropping its own connection. Replies with the counts reached so a page
 * that isn't attached any more can still report where it stopped.
 */
export async function handleSizesCancel(request, response, url) {
  // Unlike `GET /sizes`, a cancel must name the pass: falling back to "whichever is running" would let
  // a stale page stop a pass a different tab started a moment ago.
  const job = resolveJobParam(url, response, { ...JOB_PARAM, requireId: true });
  if (!job) return;

  const cancelled = cancelSizeJob(job.id);
  sendJson(response, { job: job.id, cancelled: Boolean(cancelled), done: job.results.length, total: job.queue.length });
}
