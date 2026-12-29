// @ts-check

import { readJsonBody, sendError, sendJson } from "../http/helpers.js";
import { createQueueStore, queueStore, MAX_CARDS } from "../queue/store.js";
import { MAX_CARD_BYTES } from "../queue/cards.js";
import { cancelRunningJobs } from "../jobs/add-jobs.js";
import { cancelJob, runningJob } from "../jobs/download-jobs.js";

const MAX_BODY_BYTES = MAX_CARDS * MAX_CARD_BYTES;
const MAX_UPDATES = MAX_CARDS;

/** @typedef {ReturnType<typeof createQueueStore>} QueueStore */

/** Both lists, in the shape the page draws them in. */
/** @param {QueueStore} store */
const payload = (store) => ({ clips: store.get(), done: store.getDone() });

/**
 * Answers one `/queue` request against the single pair of lists.
 *
 * @param {{ store?: QueueStore }} [options]
 */
export function createQueueHandler({ store = queueStore } = {}) {
  /**
   * @param {import("node:http").IncomingMessage} request
   * @param {import("node:http").ServerResponse} response
   */
  return async function handleQueue(request, response) {
    switch (request.method) {
      case "GET":
        return sendJson(response, payload(store));

      case "POST": {
        const body = await readJsonBody(request, { maxBytes: MAX_BODY_BYTES });
        const op = body?.op;

        if (op === "add") {
          if (!Array.isArray(body.clips)) {
            return sendError(response, 400, 'expected a JSON body like {"op":"add","clips":[…]}');
          }
          const { added, dropped } = store.addClips(body.clips, { at: body.at === "start" ? "start" : "end" });
          return sendJson(response, { ...payload(store), ...(added ? { added } : null), ...(dropped ? { dropped } : null) });
        }

        if (op === "remove") {
          if (!Array.isArray(body.links) || (body.doneIds !== undefined && !Array.isArray(body.doneIds))) {
            return sendError(response, 400, 'expected a JSON body like {"op":"remove","links":[…],"doneIds":[…]}');
          }
          const { removed } = store.removeClips(body.links, body.doneIds);
          return sendJson(response, removed ? { ...payload(store), removed } : payload(store));
        }

        if (op === "select" || op === "sizes") {
          if (!Array.isArray(body.updates)) {
            return sendError(response, 400, `expected a JSON body like {"op":"${op}","updates":[…]}`);
          }
          if (body.updates.length > MAX_UPDATES) {
            return sendError(response, 413, "Too many updates at once.");
          }
          if (op === "select") {
            const { changed } = store.setSelection(body.updates);
            return sendJson(response, changed ? { ...payload(store), changed } : payload(store));
          }
          const { stamped } = store.stampSizes(body.updates);
          return sendJson(response, stamped ? { ...payload(store), stamped } : payload(store));
        }

        if (op === "clearDone") {
          const { cleared } = store.clearDone();
          return sendJson(response, cleared ? { ...payload(store), cleared: true } : payload(store));
        }

        return sendError(response, 400, 'expected {"op":"add"|"remove"|"select"|"sizes"|"clearDone", …}');
      }

      case "DELETE": {
        cancelRunningJobs();
        const batch = runningJob();
        if (batch) cancelJob(batch, { discard: true });
        store.clearQueue();
        return sendJson(response, payload(store));
      }

      default:
        return sendError(response, 405, "method not allowed");
    }
  };
}

export const handleQueue = createQueueHandler();
