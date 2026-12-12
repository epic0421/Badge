// POST /lookup   { links: ["https://medal.tv/…", …] }  ->  202 with the job's id.
// GET  /lookup[?job=…][&seen=N]                        ->  one JSON snapshot of the lookup.
// DELETE /lookup?job=…                                 ->  stop a lookup the page can no longer reach.
//
// Pasted clip links have to be scraped before they're a collection, and a paste of a few hundred
// takes minutes. It therefore runs as a job on the server's clock exactly like a profile read or a
// link walk: it keeps going with nobody watching, it writes each clip into the stored grid as it
// lands, and the page asks how far it's got. A blocking request — which is what `POST /metadata`
// used to be — threw the whole lookup away for a tab that reloaded halfway.
//
//   GET /lookup -> { job, state, running, total, done, added, failed, clips: [ … ] }
//
// `clips` is only what has landed since the caller's last poll (it passes back the `done` it was
// given), so a page that's been watching isn't sent the records it has already drawn. A page that
// reloaded sends no `seen` and is handed the whole list.
//
// This replaces `POST /metadata`. One-off lookups stay where they are: `POST /resolve` answers a
// single clip in one request, which is the right shape for a retry and the wrong shape for a
// thousand.

import { readJsonBody, sendError, sendJson, resolveJobParam } from "../http/helpers.js";
import { MAX_CARDS } from "../collection/store.js";
import { cancelLookupJob, findJob, runningJob, snapshotPayload, startLookupJob } from "../jobs/lookup-jobs.js";

// A lookup covers at most the whole grid, so the largest list the page can build is the largest grid
// the store will hold. The default 1 MB body cap already refuses anything much bigger: a real clip
// link is ~50 bytes, so 5 000 of them is a quarter of that.
const MAX_LINKS_PER_REQUEST = MAX_CARDS;

// Job ids are hex from crypto.randomBytes; anything else is a typo or a probe, not a job.
const JOB_ID = /^[0-9a-f]{24}$/;
// Wording for the shared job-id resolver; the profile, download and link routes use the same shape.
const JOB_PARAM = {
  find: findJob,
  running: runningJob,
  pattern: JOB_ID,
  noun: "clip lookup",
  idNoun: "lookup",
  // See the same field in ./download.js: "is anything running?" is a question with an ordinary
  // empty answer, not a missing resource.
  idle: () => ({ idle: true, running: false }),
};

/**
 * Handles `POST /lookup`. Queues the links on the running lookup, or starts one, and answers `202`
 * with the job's id — the same reply `GET /lookup` gives, so the page that started a lookup and one
 * that came back to it are drawn the same way.
 *
 * A lookup is already running more often than not here: a reload and a second tab both arrive while
 * one is going, and each of them holds links the lookup hasn't got to. Those links are appended to
 * the queue rather than refused, and deduped against what's already in it, so a reload doesn't pay
 * for the same clip pages twice.
 */
export async function handleLookup(request, response) {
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

  const { ok, job, reason, joined, added } = startLookupJob(links);
  if (!ok) {
    // Two different refusals, worth telling apart: one is "this server is going away", the other is
    // "you asked about nothing". A page that shows the first when the truth is the second sends the
    // user retrying into a container that's already stopping.
    if (reason === "stopping") {
      sendError(response, 503, "This server is stopping. Try again once it has restarted.");
      return;
    }
    // An empty list is a page with nothing to look up, which is an ordinary state rather than a
    // failure — but there's no job to report, so there's nothing to poll.
    sendError(response, 400, "No clip links to look up.");
    return;
  }

  // 202 rather than 200 because the lookup is only queued at this point, and the id is the caller's
  // way of asking about it. `joined` is the only thing that lets a page tell "my lookup" from
  // "someone else's" when deciding whether it may cancel on the way out.
  //
  // The queued count is spelled `queued` rather than `added` here, unlike the link walk and the size
  // pass: this job's snapshot already carries an `added`, and it means something else — clips that
  // reached the grid. Overwriting it would make a paste whose links partly failed report "Added 100
  // clips" over the 97 that arrived, which is the one number on the page the user checks.
  sendJson(response, snapshotPayload(job, 0, { joined: Boolean(joined), queued: added }), 202);
}

/**
 * Handles `GET /lookup` — the question a page asks on a timer, and the way back to a lookup it
 * started and lost by reloading, or one running in another tab. With `?job=`, it's that lookup
 * (running or finished, while it's still remembered); without, it's whichever lookup is running.
 *
 * `?seen=N` says how many records the caller already has, and only the rest come back. It's an
 * optimisation and nothing else: leave it off and the reply is the whole list from the beginning.
 */
export function handleLookupStatus(request, response, url) {
  const job = resolveJobParam(url, response, JOB_PARAM);
  if (!job) return;

  const raw = Number(url?.searchParams?.get("seen"));
  sendJson(response, snapshotPayload(job, Number.isInteger(raw) && raw > 0 ? raw : 0));
}

/**
 * Handles `DELETE /lookup?job=…` — stops a lookup running on the server's clock, which the page's
 * Cancel button can no longer do by dropping its own connection. Replies with the counts reached so a
 * page that isn't attached any more can still report where it stopped.
 */
export async function handleLookupCancel(request, response, url) {
  // Unlike `GET /lookup`, a cancel must name the lookup: falling back to "whichever is running" would
  // let a stale page stop a lookup a different tab started a moment ago.
  const job = resolveJobParam(url, response, { ...JOB_PARAM, requireId: true });
  if (!job) return;

  const cancelled = cancelLookupJob(job.id);
  sendJson(response, { job: job.id, cancelled: Boolean(cancelled), done: job.results.length, total: job.links.length });
}
