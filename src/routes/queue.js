// @ts-check
// GET   /queue                 -> the queue and the done list
// POST  /queue  { op: …, … }   -> change them, and get the result back
// DELETE /queue                 -> empty the queue, leaving the done list
//
// The queue the page shows, held on the server so it survives a reload and appears in a tab that was
// never there. ../queue/store.js explains why the server is the right place for it, and why
// nothing here is written to disk.
//
//   {"clips":[…],"done":[…]}   the queue, and the clips this server has saved
//   {"clips":[],"done":[…]}    nothing queued; a DELETE answers with what's left, which is the record
//
// There is one queue and no identity: the app has no login and binds to loopback by default, so the
// reach of the port is already the reach of the queue.
//
// A change is an *operation*, not a queue. `op` says which, and each one carries only what it's about:
//
//   {"op":"add","clips":[…],"at":"start"|"end"}  append/prepend, skipping clips already queued
//   {"op":"remove","links":[…],"doneIds":[…]}    take those queue tiles and record rows out
//   {"op":"select","updates":[{"link":…,"selected":…}]}
//   {"op":"sizes","updates":[{"link":…,"size":…,"probed":…}]}
//   {"op":"clearDone"}                           empty the done list, and forget which clips saved
//
// Every one answers with the queue it now holds, so the page never has to guess what its write did —
// and the counts (`added`/`dropped`, `removed`, `changed`, `stamped`) say what actually
// happened, which is not always what the page asked for.
//
// There is no whole-queue write, and that's the point. A page sending "this is the queue" forces the
// server to guess whether a card it didn't receive means "removed" or "hasn't heard yet", and getting
// that guess wrong is how a clip silently disappears from somebody's list. An operation can't erase
// what it doesn't name, so no tab needs to be current to write safely.

import { readJsonBody, sendError, sendJson } from "../http/helpers.js";
import { createQueueStore, queueStore, MAX_CARDS } from "../queue/store.js";
import { MAX_CARD_BYTES } from "../queue/cards.js";
import { cancelRunningJobs } from "../jobs/add-jobs.js";
import { cancelJob, runningJob } from "../jobs/download-jobs.js";

// Derived, not picked. A cap on cards chosen by feel and a cap on bytes chosen by feel drift apart,
// and when they do the page loses a queue it was told it could have — a flat 4 MB body limit would
// have refused a 5 000-card write while the store was still accepting cards. `MAX_CARD_BYTES` is a
// measured card with room to spare, so the two limits move together.
const MAX_BODY_BYTES = MAX_CARDS * MAX_CARD_BYTES;
// "Select all" on a big profile is one write. Past the queue's own size the request is refused rather
// than silently half-applied, because a page that got a refusal knows to send less.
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
          // Echo what the queue holds now, not what was sent: cards that failed sanitisation were
          // dropped and clips already queued were skipped, and a page that adopts the server's answer
          // rather than its own intent can't drift from it. `dropped` is how many valid clips the card
          // cap refused — the page tells the user, because losing the tail of a big list silently looks
          // like the clips vanished.
          const { added, dropped } = store.addClips(body.clips, { at: body.at === "start" ? "start" : "end" });
          return sendJson(response, { ...payload(store), ...(added ? { added } : null), ...(dropped ? { dropped } : null) });
        }

        if (op === "remove") {
          if (!Array.isArray(body.links) || (body.doneIds !== undefined && !Array.isArray(body.doneIds))) {
            return sendError(response, 400, 'expected a JSON body like {"op":"remove","links":[…],"doneIds":[…]}');
          }
          // `links` names queue tiles (a clip is only ever queued once, so its link is enough);
          // `doneIds` names individual record rows, because the same clip can hold several and the
          // page's X is on one of them. Either half may be empty, but at least one must be a list.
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
          // The done list's own clear, and the only one. It carries no payload because it names no
          // clips. What it frees is the room the card cap counts both lists against — a record that
          // only shrinks one row at a time eventually refuses every add.
          //
          // Unlike a DELETE, it stops nothing: the fetch writes into the *queue*, which is untouched
          // here, so cancelling a mid-clear job would throw away paid-for work for no reason.
          const { cleared } = store.clearDone();
          return sendJson(response, cleared ? { ...payload(store), cleared: true } : payload(store));
        }

        // An unknown or missing `op` is refused rather than treated as a no-op: a page that got a 400
        // here knows its write didn't land, rather than showing a change the server never made.
        return sendError(response, 400, 'expected {"op":"add"|"remove"|"select"|"sizes"|"clearDone", …}');
      }

      case "DELETE": {
        // Cancelled *before* the queue is emptied, and every half is synchronous, so nothing can land
        // in between. The order matters because the fetch both *inserts* and answers a poller from its
        // own log: cancelling sets `job.discard`, which makes an in-flight scrape throw its answer away
        // instead of adding a deleted clip back to the empty grid, and empties the clips a finished job
        // would otherwise hand to the next tab that polls it. Emptying the queue first leaves a real
        // window open for that insert.
        //
        // It has to be the server that does this: a page only cancels a job it *owns*, and the tab that
        // started one may be closed, or may be a second tab that never sees this clear at all. And the
        // clear has to stop the job — every clip page and CDN probe still to be made is spent on cards
        // that no longer exist.
        cancelRunningJobs();
        // The save goes the same way, for the same reason: its remaining clips are cards that no longer
        // exist. It matters more here than it looks, because a batch drives itself from the work list it
        // was handed at the start and so carries straight on regardless — while each clip it lands is
        // recorded by moving *its queue card* into the done list (`markSaved`), and a cleared card is
        // not there to move. A batch left running past a clear therefore writes files nobody is told
        // about: the page counts them, the folder holds them, and "Download again" has no row to reach
        // them with. Cancelling first closes that: the clips already on disk were recorded as they
        // landed, and the ones still to come are never written.
        //
        // The page narrows this to a few seconds rather than closing it: a tab's own clear button is
        // disabled while it is saving, and an idle sibling picks the batch up from its 5-second job
        // watch (../lib/job-watch.js) and disables its own. But the watch is a poll, not a doorbell, so
        // between a Download press and the next tick a second tab's button is still live — and a
        // scripted client never asks at all.
        const batch = runningJob();
        if (batch) cancelJob(batch);
        store.clearQueue();
        // The done list is left alone too, and the answer carries it: the page re-reads from this
        // response, so sending `done: []` would empty the record on screen as well as on the server.
        return sendJson(response, payload(store));
      }

      default:
        // The router answers a wrong method with a 405 before reaching here; this is only reachable
        // if the table and this switch drift apart, which is a bug worth naming rather than hiding.
        return sendError(response, 405, "method not allowed");
    }
  };
}

export const handleQueue = createQueueHandler();
