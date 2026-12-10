// POST /profile   { url: "https://medal.tv/u/<name>" }  ->  a stream of the profile scrape.
// GET  /profile[?job=…]                                  ->  attach to a running (or finished) scrape.
// DELETE /profile?job=…                                  ->  stop a scrape the page can no longer reach.
//
// A profile read used to be one blocking request that answered with every clip at the very end.
// A big profile takes a while, and reloading the tab mid-read threw away everything collected so
// far and left nothing to resume — the collection came back empty. So the scrape now runs as a job
// on the server's clock, exactly like a download: it reports progress as pages land, any viewer can
// detach and re-attach, and the finished result is kept for a short while.
//
//   {"status":"snapshot","job":"…","url":"…","state":"running","count":120,"clips":[…]}
//   {"status":"progress","job":"…","count":180,"newClips":[…]}
//   {"status":"result","job":"…","username":"…","clips":[…],"note":"","error":""}
//   {"status":"cancelled","job":"…","count":180}
//
// `clips` on the snapshot is everything read so far and `newClips` only what the latest page
// added, so a page that comes back halfway through is redrawn from the snapshot rather than by
// replaying the lines it missed.
//
// The clips still arrive without their video urls (most of a profile's clips are disguised); the
// browser fills those in from POST /resolve as before. `result` is the same shape the old blocking
// reply had — { username, clips, note, error } — so nothing downstream changed.

import { readJsonBody, sendError, sendJson, openNdjsonStream, resolveJobParam } from "../http/helpers.js";
import { attach, cancelProfileJob, findJob, runningJob, startProfileJob } from "../jobs/profile-jobs.js";

// Job ids are hex from crypto.randomUUID; anything else is a typo or a probe, not a job.
const JOB_ID = /^[0-9a-f-]{36}$/i;
// Wording for the shared job-id resolver; the download route uses the same shape with its own noun.
const JOB_PARAM = { find: findJob, running: runningJob, pattern: JOB_ID, noun: "profile fetch", idNoun: "profile" };

/**
 * Handles `POST /profile`. Starts scraping the profile (or joins the scrape already running for
 * it) and streams the job's events, opening with a snapshot of anything read so far — the same
 * reply `GET /profile` gives, so the page that started a scrape and a page that came back to it
 * are drawn the same way.
 */
export async function handleProfile(request, response) {
  const body = await readJsonBody(request, {
    validate: (value) => typeof value?.url === "string",
  });

  if (!body) {
    sendError(response, 400, 'Expected a JSON body like {"url": "https://medal.tv/u/username"}.');
    return;
  }

  const { ok, job, reason, joined } = startProfileJob(body.url);
  if (!ok) {
    // Two different refusals, worth telling apart: one is "wait a moment", the other is "this
    // server is going away", and a page that shows the first when the truth is the second sends
    // the user retrying into a container that's already stopping.
    if (reason === "stopping") {
      sendError(response, 503, "This server is stopping. Try again once it has restarted.");
      return;
    }
    sendError(response, 429, "Too many profile fetches are running. Try again shortly.");
    return;
  }

  openNdjsonStream(response);
  // `joined` tells the page it attached to a scrape this request didn't start, which is the only
  // thing that lets it tell "my scrape" from "someone else's" when deciding whether to cancel on
  // the way out.
  attach(job, response, { joined: Boolean(joined) });
}

/**
 * Handles `GET /profile` — the way back to a scrape the page started and lost by reloading, or one
 * running in another tab. With `?job=`, it's that scrape (running or finished, while it's still
 * remembered); without, it's whichever scrape is running right now. Either way the reply is the
 * same snapshot + live stream `POST /profile` gave, so a page can redraw a fetch it never saw begin.
 */
export async function handleProfileStatus(request, response, url) {
  const job = resolveJobParam(url, response, JOB_PARAM);
  if (!job) return;

  openNdjsonStream(response);
  attach(job, response);
}

/**
 * Handles `DELETE /profile?job=…` — stops a scrape running on the server's clock, which the page's
 * Cancel button can no longer do by dropping its own connection. Replies with the count reached so
 * a page that isn't attached any more can still report where it stopped.
 */
export async function handleProfileCancel(request, response, url) {
  // Unlike `GET /profile`, a cancel must name the scrape: falling back to "whichever is running"
  // would let a stale page stop a fetch a different tab started a moment ago.
  const job = resolveJobParam(url, response, { ...JOB_PARAM, requireId: true });
  if (!job) return;

  const cancelled = cancelProfileJob(job.id);
  sendJson(response, { job: job.id, cancelled: Boolean(cancelled), clips: job.collected.length });
}
