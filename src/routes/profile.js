// POST /profile   { url: "https://medal.tv/u/<name>" }  ->  202 with the job's id.
// GET  /profile[?job=…][&seen=N]                         ->  one JSON snapshot of the scrape.
// DELETE /profile?job=…                                  ->  stop a scrape the page can no longer reach.
//
// A profile read used to be one blocking request that answered with every clip at the very end.
// A big profile takes a while, and reloading the tab mid-read threw away everything collected so
// far and left nothing to resume — the collection came back empty. So the scrape runs as a job on
// the server's clock, exactly like a download: it keeps whatever it has read, and the page asks how
// far it's got.
//
//   GET /profile -> { job, url, state, count, clips: [ … ], newClips: [ … ], username, note, error }
//
// `clips` is everything read so far and `newClips` only what has arrived since the caller's last
// poll (it passes back the `count` it was given), so a page that comes back halfway through is
// redrawn from `clips` while one that's been watching isn't sent the profile again from the start.
//
// The clips still arrive without their video urls (most of a profile's clips are disguised); the
// browser fills those in from POST /resolve as before. `username`, `note` and `error` are the shape
// the old blocking reply had, so nothing downstream changed.

import { readJsonBody, sendError, sendJson, resolveJobParam } from "../http/helpers.js";
import { cancelProfileJob, findJob, runningJob, snapshotPayload, startProfileJob } from "../jobs/profile-jobs.js";

// Job ids are hex from crypto.randomUUID; anything else is a typo or a probe, not a job.
const JOB_ID = /^[0-9a-f-]{36}$/i;
// Wording for the shared job-id resolver; the download route uses the same shape with its own noun.
const JOB_PARAM = {
  find: findJob,
  running: runningJob,
  pattern: JOB_ID,
  noun: "profile fetch",
  idNoun: "profile",
  // See the same field in ./download.js: "is anything running?" is a question with an ordinary
  // empty answer, not a missing resource.
  idle: () => ({ idle: true, running: false }),
};

/**
 * Handles `POST /profile`. Starts scraping the profile (or joins the scrape already running for
 * it) and answers `202` with the job's id, which is how the page then asks about it — the same
 * reply `GET /profile` gives, so the page that started a scrape and one that came back to it are
 * drawn the same way.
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

  // 202 rather than 200 because the scrape is only queued at this point, and the id is the caller's
  // way of asking about it.
  //
  // `joined` tells the page it joined a scrape this request didn't start, which is the only thing
  // that lets it tell "my scrape" from "someone else's" when deciding whether to cancel on the
  // way out. The page can't infer it from the id: the server hands the same id to whoever asks.
  sendJson(response, snapshotPayload(job, 0, { joined: Boolean(joined) }), 202);
}

/**
 * Handles `GET /profile` — the question a page asks on a timer, and the way back to a scrape it
 * started and lost by reloading, or one running in another tab. With `?job=`, it's that scrape
 * (running or finished, while it's still remembered); without, it's whichever scrape is running.
 *
 * `?seen=N` says how many clips the caller already has, and only the rest come back in `newClips`.
 * It's an optimisation and nothing else: leave it off and the reply is the same list from the
 * beginning, which is what a page that has lost its grid has to send.
 */
export function handleProfileStatus(request, response, url) {
  const job = resolveJobParam(url, response, JOB_PARAM);
  if (!job) return;

  const raw = Number(url?.searchParams?.get("seen"));
  sendJson(response, snapshotPayload(job, Number.isInteger(raw) && raw > 0 ? raw : 0));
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
