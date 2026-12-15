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
// reach of the port is already the reach of the queue. Keying it per browser would only separate two
// browsers on one machine, and cost a cookie, a per-client cap and an idle sweep to keep.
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
import { queueStore, MAX_CARDS } from "../queue/store.js";
import { MAX_CARD_BYTES } from "../queue/cards.js";
import { cancelRunningJobs } from "../jobs/link-jobs.js";
import { cancelRunningJobs as cancelRunningLookupJobs } from "../jobs/lookup-jobs.js";
import { cancelRunningJobs as cancelRunningSizeJobs } from "../jobs/size-jobs.js";
import { cancelRunningJobs as cancelRunningProfileJobs, isDiscardedJob } from "../jobs/profile-jobs.js";
import { cancelRunningJobs as cancelRunningAddJobs } from "../jobs/add-jobs.js";

// Derived, not picked. A cap on cards chosen by feel and a cap on bytes chosen by feel drift apart,
// and when they do the page loses a queue it was told it could have: a 5 000-card queue measures
// 761 bytes a card, which is 3.81 MB — so a flat 4 MB body limit would have refused the write while
// the store was still accepting cards, and one more field's worth of title text would have closed the
// gap entirely. `MAX_CARD_BYTES` is that measurement with room to spare, so the two limits move
// together.
const MAX_BODY_BYTES = MAX_CARDS * MAX_CARD_BYTES;
// "Select all" on a big profile is one write, and a page that batches its ticks could plausibly send
// a thousand at once. Past the queue's own size the request is refused rather than silently
// half-applied, because a page that got a refusal knows to send less.
const MAX_UPDATES = MAX_CARDS;

/** Both lists, in the shape the page draws them in. */
const payload = (store) => ({ clips: store.get(), done: store.getDone() });

/**
 * Answers one `/queue` request against the single pair of lists.
 */
export function createQueueHandler({ store = queueStore } = {}) {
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
          // `job` names the profile scrape these clips came from, when they did. A scrape's clips only
          // ever reach the grid because a page put them there, so "Clear queue" can't take them back on
          // its own: the write a page issued a moment earlier may still be on the wire. Refusing a write
          // from a discarded scrape is the other half of the cancel — see `isDiscardedJob`.
          //
          // The refusal answers 200 with the queue as it now stands rather than an error: the operation
          // *is* applied, in the sense that the page's intent ("these clips are gone") is exactly what
          // the empty queue says. A 4xx would have the page retry it three times and then tell the user
          // the server wouldn't store their queue, over a queue they just emptied.
          if (isDiscardedJob(body.job)) return sendJson(response, payload(store));
          // Echo what the queue holds now, not what was sent: cards that failed sanitisation were
          // dropped and clips already queued or already saved were skipped, and a page that adopts the
          // server's answer rather than its own intent can't drift from it. `dropped` is how many valid
          // clips the card cap refused — the page tells the user, because losing the tail of a big list
          // silently looks like the clips vanished.
          const { cards, added, dropped } = store.addClips(body.clips, { at: body.at === "start" ? "start" : "end" });
          const out = payload(store);
          if (added) out.added = added;
          if (dropped) out.dropped = dropped;
          return sendJson(response, out);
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
          const result = op === "select" ? store.setSelection(body.updates) : store.stampSizes(body.updates);
          const key = op === "select" ? "changed" : "stamped";
          return sendJson(response, result[key] ? { ...payload(store), [key]: result[key] } : payload(store));
        }

        if (op === "clearDone") {
          // The done list's own clear, and the only one. It carries no payload because it names no
          // clips. What it frees is the room the card cap counts both lists against — a record that
          // only shrinks one row at a time eventually refuses every add.
          //
          // Unlike a DELETE, it stops nothing. The running jobs write into the *queue*, and the queue
          // is untouched here — a size pass or a link walk mid-record-clear still holds every card it
          // is working on, so cancelling them would throw away paid-for work for no reason.
          const { cleared } = store.clearDone();
          return sendJson(response, cleared ? { ...payload(store), cleared: true } : payload(store));
        }

        // An unknown or missing `op` is refused rather than treated as a no-op: a page that got a 400
        // here knows its write didn't land, and can say so, rather than showing a change the server
        // never made.
        return sendError(response, 400, 'expected {"op":"add"|"remove"|"select"|"sizes"|"clearDone", …}');
      }

      case "DELETE": {
        // Cancelled *before* the queue is emptied, and every half is synchronous, so nothing can land
        // in between: a job whose write was already in flight has its clips cleared with everything
        // else. What happens to a job that wakes up afterwards differs by kind, and the difference is
        // deliberate. The walk and the size pass only ever *stamp* a card that is already on the
        // queue, so a late answer is a no-op. A lookup is the one job that *inserts*, so cancelling it
        // also sets `job.discard`, which makes its in-flight scrapes throw the answer away instead of
        // adding a deleted clip back to the empty queue (see `flushBuffer` in jobs/lookup-jobs.js).
        // Emptying the queue first would leave a real window open for that insert, so the order stays.
        //
        // A profile scrape inserts nothing of its own — the *page* is what puts its clips on the grid —
        // but it's the one job whose clips reach a page through the snapshot rather than only through
        // the queue. So it gets `discard` too, and for a sharper reason: a snapshot that still carried
        // the list would let any tab that's still polling re-add clips the user just cleared, and a
        // tab that merely joined the read has no way to know the queue was emptied. Dropping the
        // collected clips covers the scrape that finished a moment before the clear, whose snapshot
        // answers with the whole list to whoever asks next.
        //
        // The add job is both of those at once, which is why it has to be here: it inserts, and its
        // clips reach a page through the snapshot. Leaving it running is the one way a clear can be
        // undone — the grid empties, the job carries on reading, and the next `GET /queue` (a reload,
        // a second tab) hands back the clips the user just deleted.
        cancelRunningAddJobs();
        cancelRunningJobs();
        cancelRunningLookupJobs();
        cancelRunningProfileJobs();
        cancelRunningSizeJobs();
        store.clearQueue();
        // A job is only ever worth its requests while the queue it writes into still holds those
        // clips. Once the user has emptied it, every clip page, Medal page and CDN probe still to be
        // made is spent on a card that no longer exists, so the clear stops the jobs rather than
        // leaving them to notice.
        //
        // It has to be the server that does this. A page only cancels a job it *owns*, and the tab
        // that started one may be closed, or may be a second tab that never sees this clear at all.
        // Each module logs the jobs it stops, so there's nothing to add here beyond calling them.
        //
        // The links-box draft is left alone: it's the user's typing, not part of the queue, and
        // the button that empties it says "Clear text".
        //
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
