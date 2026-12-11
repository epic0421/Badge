// POST /links   { links: ["https://medal.tv/…", …] }  ->  202 with the job's id.
// GET  /links[?job=…][&seen=N]                        ->  one JSON snapshot of the walk.
// DELETE /links?job=…                                 ->  stop a walk the page can no longer reach.
//
// The links of clips Medal disguises cost a whole clip page each to obtain, so the walk takes
// minutes on a big profile. It therefore runs as a job on the server's clock exactly like a profile
// read or a save: it keeps going with nobody watching, it writes each url into the stored grid as it
// lands, and the page asks how far it's got. A blocking request — which is what `POST /resolve`
// used to be — threw the whole pass away for a tab that reloaded halfway.
//
//   GET /links -> { job, state, running, total, done, failed, unanswered, urls: [ … ] }
//
// `urls` is only what has arrived since the caller's last poll (it passes back the `done` it was
// given), so a page that's been watching isn't sent the answers it has already painted. A page that
// reloaded sends no `seen` and is handed the whole list.
//
// This replaces `POST /resolve` for the page's background pass. That endpoint stays for one-off
// lookups — it answers a single clip in one request, which is the right shape for a retry and the
// wrong shape for a thousand.

import { readJsonBody, sendError, sendJson, resolveJobParam } from "../http/helpers.js";
import { MAX_CARDS } from "../collection/store.js";
import { cancelLinkJob, findJob, runningJob, snapshotPayload, startLinkJob } from "../jobs/link-jobs.js";

// A walk covers at most the whole grid, so the largest list the page can build is the largest grid
// the store will hold. The default 1 MB body cap already refuses anything much bigger: a real clip
// link is ~50 bytes, so 5 000 of them is a quarter of that.
const MAX_LINKS_PER_REQUEST = MAX_CARDS;

// Job ids are hex from crypto.randomBytes; anything else is a typo or a probe, not a job.
const JOB_ID = /^[0-9a-f]{24}$/;
// Wording for the shared job-id resolver; the profile and download routes use the same shape.
const JOB_PARAM = {
  find: findJob,
  running: runningJob,
  pattern: JOB_ID,
  noun: "link fetch",
  idNoun: "link",
  // See the same field in ./download.js: "is anything running?" is a question with an ordinary
  // empty answer, not a missing resource.
  idle: () => ({ idle: true, running: false }),
};

/**
 * Handles `POST /links`. Queues the links on the running walk, or starts one, and answers `202` with
 * the job's id — the same reply `GET /links` gives, so the page that started a walk and one that came
 * back to it are drawn the same way.
 *
 * A walk is already running more often than not here: a reload, a second tab, and the tail of a
 * profile fetch all arrive while one is going, and each of them holds clips the walk hasn't got to.
 * Those links are appended to the queue rather than refused, and deduped against what's already in
 * it, so a reload doesn't pay for the same clip pages twice.
 */
export async function handleLinks(request, response) {
  const body = await readJsonBody(request, {
    validate: (value) => Array.isArray(value?.links) && value.links.every((link) => typeof link === "string"),
  });

  if (!body) {
    sendError(response, 400, 'Expected a JSON body like {"links": ["https://medal.tv/clips/…"]}.');
    return;
  }

  const links = body.links.map((link) => link.trim()).filter(Boolean);
  if (links.length > MAX_LINKS_PER_REQUEST) {
    sendError(response, 400, `too many links (${links.length}) — the limit is ${MAX_LINKS_PER_REQUEST} per request`);
    return;
  }

  // `force` is a user asking for a refused clip's link again rather than the page chasing what it's
  // missing. It arrives here because the walk decides whether a clip is worth a clip page by reading
  // the stored refusal, and only the server can clear that before the read happens.
  const { ok, job, reason, joined, added } = startLinkJob(links, { force: body.force === true });
  if (!ok) {
    // Two different refusals, worth telling apart: one is "this server is going away", the other is
    // "you asked about nothing". A page that shows the first when the truth is the second sends the
    // user retrying into a container that's already stopping.
    if (reason === "stopping") {
      sendError(response, 503, "This server is stopping. Try again once it has restarted.");
      return;
    }
    // An empty list is a page with nothing to chase, which is an ordinary state rather than a
    // failure — but there's no job to report, so there's nothing to poll.
    sendError(response, 400, "No clip links to fetch.");
    return;
  }

  // 202 rather than 200 because the walk is only queued at this point, and the id is the caller's way
  // of asking about it. `joined` is the only thing that lets a page tell "my walk" from "someone
  // else's" when deciding whether it may cancel on the way out.
  sendJson(response, snapshotPayload(job, 0, { joined: Boolean(joined), added }), 202);
}

/**
 * Handles `GET /links` — the question a page asks on a timer, and the way back to a walk it started
 * and lost by reloading, or one running in another tab. With `?job=`, it's that walk (running or
 * finished, while it's still remembered); without, it's whichever walk is running.
 *
 * `?seen=N` says how many answers the caller already has, and only the rest come back. It's an
 * optimisation and nothing else: leave it off and the reply is the whole list from the beginning.
 */
export function handleLinksStatus(request, response, url) {
  const job = resolveJobParam(url, response, JOB_PARAM);
  if (!job) return;

  const raw = Number(url?.searchParams?.get("seen"));
  sendJson(response, snapshotPayload(job, Number.isInteger(raw) && raw > 0 ? raw : 0));
}

/**
 * Handles `DELETE /links?job=…` — stops a walk running on the server's clock, which the page's Cancel
 * button can no longer do by dropping its own connection. Replies with the counts reached so a page
 * that isn't attached any more can still report where it stopped.
 */
export async function handleLinksCancel(request, response, url) {
  // Unlike `GET /links`, a cancel must name the walk: falling back to "whichever is running" would
  // let a stale page stop a fetch a different tab started a moment ago.
  const job = resolveJobParam(url, response, { ...JOB_PARAM, requireId: true });
  if (!job) return;

  const cancelled = cancelLinkJob(job.id);
  sendJson(response, { job: job.id, cancelled: Boolean(cancelled), done: job.results.length, total: job.links.length });
}
