// @ts-check
// POST /add    { links: ["https://medal.tv/…", …], force?: true }  ->  202 with the job's id.
// GET  /add[?job=…][&seen=N]                                       ->  one JSON snapshot of the job.
// DELETE /add?job=…                                                ->  stop a job the page can't reach.
//
// This is the whole of "Fetch": the links the user pasted go in, and a queue comes out. Profile
// links, clip links, disguised clips and file sizes are all the server's business from here — the
// page doesn't say which kind of work a link needs, and it doesn't hand clips from one stage of the
// pipeline to the next.
//
//   POST /add -> { job, state, running, phase, total, read, added, … , events: [ … ] }
//
// The reply is the same shape `GET /add` gives, so the page that started a job and one that came
// back to it are drawn the same way. `events` is only what has happened since the caller's last poll
// (it passes back the `done` it was given); a page that reloaded sends no `seen` and is handed the
// whole log.
//
// One job at a time, and joining rather than refusing is the normal path: a reload, a second tab and
// a second paste all arrive while one is going, and each holds links the job hasn't got to.

import { readJsonBody, sendError, sendJson, resolveJobParam, JOB_ID, idleSnapshot, STOPPING_MESSAGE } from "../http/helpers.js";
import { MAX_CARDS } from "../queue/store.js";
import { cancelAddJob, findJob, runningJob, snapshotPayload, startAddJob } from "../jobs/add-jobs.js";

// A job fills at most the whole grid, so the largest list the page can build is the largest grid the
// store will hold. The default 1 MB body cap already refuses anything much bigger.
const MAX_LINKS_PER_REQUEST = MAX_CARDS;

// The add job's own shape is stated by ../jobs/add-jobs.js, which is where it's built; the route only
// has to name it so `resolveJobParam` hands the same shape back to the snapshot and the cancel reply.
/** @typedef {import("../jobs/add-jobs.js").AddJob} AddJob */

// Wording for the shared job-id resolver; the download route uses the same shape.
const JOB_PARAM = {
  find: /** @type {(id: string) => AddJob | null} */ (findJob),
  running: /** @type {() => AddJob | null} */ (runningJob),
  pattern: JOB_ID,
  noun: "add job",
  idNoun: "add",
  idle: idleSnapshot,
};

/**
 * Handles `POST /add`. Queues the links on the running job, or starts one, and answers `202` with
 * the job's id.
 *
 * `force` is a user asking for a refused clip's link again rather than the page chasing what it's
 * missing. It arrives here because the job decides whether a clip is worth a clip page by reading
 * the stored refusal, and only the server can clear that before the read happens.
 *
 * `sweep` asks for the stored grid's outstanding work too — the disguised clips and unmeasured files
 * a previous job never got to. It's what a page sends after drawing a grid it didn't build, so the
 * page never has to send a copy of the grid to ask the server to finish it. With no `links`, it's the
 * whole request: "finish what's there".
 *
 * @param {import("node:http").IncomingMessage} request
 * @param {import("node:http").ServerResponse} response
 */
export async function handleAdd(request, response) {
  const body = await readJsonBody(request, {
    validate: (value) =>
      Array.isArray(value?.links) && value.links.every((/** @type {unknown} */ link) => typeof link === "string"),
  });

  if (!body) {
    sendError(response, 400, 'Expected a JSON body like {"links": ["https://medal.tv/u/exampleuser"]}.');
    return;
  }

  const links = body.links.map((/** @type {string} */ link) => link.trim()).filter(Boolean);
  if (links.length > MAX_LINKS_PER_REQUEST) {
    sendError(response, 400, `too many links (${links.length}) — the limit is ${MAX_LINKS_PER_REQUEST} per request`);
    return;
  }

  const started = startAddJob(links, { force: body.force === true, sweep: body.sweep === true });
  if (!started.ok) {
    // Three different refusals, worth telling apart: one is "this server is going away", one is
    // "you asked about nothing", and one is "there's nothing left to do". A page that shows the first
    // when the truth is the third sends the user retrying into a container that's already stopping.
    if (started.reason === "stopping") {
      sendError(response, 503, STOPPING_MESSAGE);
      return;
    }
    // Every link was a real Medal link that's already finished. That's an ordinary answer rather than
    // a failure, so it's a 200 with an idle snapshot — and `nothingNew` is what lets the page say
    // "already in your queue" rather than "paste some links".
    if (started.reason === "nothing-new") {
      sendJson(response, { ...idleSnapshot(), nothingNew: true });
      return;
    }
    // Nothing usable in the box at all is the one case that really is the caller's mistake.
    sendError(response, 400, "Nothing to fetch — those aren't Medal links.");
    return;
  }

  // 202 rather than 200 because the work is only queued at this point, and the id is the caller's way
  // of asking about it. `joined` is the only thing that lets a page tell "my job" from "someone
  // else's" when deciding whether it may cancel on the way out.
  sendJson(response, snapshotPayload(started.job, 0, { joined: Boolean(started.joined), queued: started.added }), 202);
}

/**
 * Handles `GET /add` — the question a page asks on a timer, and the way back to a job it started and
 * lost by reloading, or one running in another tab. With `?job=`, it's that job (running or
 * finished, while it's still remembered); without, it's whichever job is running.
 *
 * `?seen=N` says how many events the caller already has, and only the rest come back. It's an
 * optimisation and nothing else: leave it off and the reply is the whole log from the beginning.
 *
 * @param {import("node:http").IncomingMessage} _request
 * @param {import("node:http").ServerResponse} response
 * @param {URL} url
 */
export function handleAddStatus(_request, response, url) {
  const job = resolveJobParam(url, response, JOB_PARAM);
  if (!job) return;

  const raw = Number(url?.searchParams?.get("seen"));
  sendJson(response, snapshotPayload(job, Number.isInteger(raw) && raw > 0 ? raw : 0));
}

/**
 * Handles `DELETE /add?job=…` — stops a job running on the server's clock, which the page's Cancel
 * button can no longer do by dropping its own connection. Replies with the counts reached so a page
 * that isn't attached any more can still report where it stopped.
 *
 * @param {import("node:http").IncomingMessage} _request
 * @param {import("node:http").ServerResponse} response
 * @param {URL} url
 */
export async function handleAddCancel(_request, response, url) {
  // Unlike `GET /add`, a cancel must name the job: falling back to "whichever is running" would let
  // a stale page stop a job a different tab started a moment ago.
  const job = resolveJobParam(url, response, { ...JOB_PARAM, requireId: true });
  if (!job) return;

  const cancelled = cancelAddJob(job.id);
  sendJson(response, { job: job.id, cancelled: Boolean(cancelled), read: job.read, added: job.added });
}
