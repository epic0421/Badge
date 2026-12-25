// @ts-check

import { readJsonBody, sendError, sendJson, resolveJobParam, JOB_ID, idleSnapshot, STOPPING_MESSAGE } from "../http/helpers.js";
import { MAX_CARDS } from "../queue/store.js";
import { cancelAddJob, findJob, runningJob, snapshotPayload, startAddJob } from "../jobs/add-jobs.js";

const MAX_LINKS_PER_REQUEST = MAX_CARDS;

/** @typedef {import("../jobs/add-jobs.js").AddJob} AddJob */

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
    if (started.reason === "stopping") {
      sendError(response, 503, STOPPING_MESSAGE);
      return;
    }
    if (started.reason === "nothing-new") {
      sendJson(response, { ...idleSnapshot(), nothingNew: true });
      return;
    }
    sendError(response, 400, "Nothing to fetch — those aren't Medal links.");
    return;
  }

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
  const job = resolveJobParam(url, response, { ...JOB_PARAM, requireId: true });
  if (!job) return;

  const cancelled = cancelAddJob(job.id);
  sendJson(response, { job: job.id, cancelled: Boolean(cancelled), read: job.read, added: job.added });
}
