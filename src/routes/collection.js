// GET   /collection                       -> the cards on screen
// POST  /collection  { op: …, … }         -> change the grid, and get the result back
// DELETE /collection                       -> empty it
//
// The grid the page shows, held on the server so it survives a reload and appears in a tab that was
// never there. ../collection/store.js explains why the server is the right place for it.
//
//   {"clips":[…]}   the stored cards, in the order they sit
//   {"clips":[]}    the grid is empty (a fresh instance, or right after a clear)
//
// There is one grid and no identity: the app has no login and binds to loopback by default, so the
// reach of the port is already the reach of the grid. Keying it per browser would only separate two
// browsers on one machine, and cost a cookie, a per-client cap and an idle sweep to keep.
//
// A change is an *operation*, not a grid. `op` says which, and each one carries only what it's about:
//
//   {"op":"add","clips":[…],"at":"start"|"end"}  append/prepend, skipping clips already here
//   {"op":"remove","links":[…]}                  take those clips out
//   {"op":"select","updates":[{"link":…,"selected":…}]}
//   {"op":"sizes","updates":[{"link":…,"size":…,"probed":…}]}
//
// Every one answers with the grid it now holds, so the page never has to guess what its write did —
// and the counts (`added`/`dropped`, `removed`, `changed`, `stamped`) say what actually happened,
// which is not always what the page asked for.
//
// There is no whole-grid write, and that's the point. A page sending "this is the grid" forces the
// server to guess whether a card it didn't receive means "removed" or "hasn't heard yet", and getting
// that guess wrong is how a clip silently disappears from somebody's list. It's also why the server
// used to have to carry a "Downloaded" mark or a resolved link across from the old grid on every
// write: a stale tab's whole-grid write would otherwise erase what the server itself had recorded.
// An operation can't erase what it doesn't name, so no tab needs to be current to write safely.

import { readJsonBody, sendError, sendJson } from "../http/helpers.js";
import { collectionStore, MAX_CARDS } from "../collection/store.js";
import { MAX_CARD_BYTES } from "../collection/cards.js";
import { cancelRunningJobs } from "../jobs/link-jobs.js";
import { cancelRunningJobs as cancelRunningLookupJobs } from "../jobs/lookup-jobs.js";
import { cancelRunningJobs as cancelRunningSizeJobs } from "../jobs/size-jobs.js";
import { clearRetryOffer } from "../jobs/download-jobs.js";

// Derived, not picked. A cap on cards chosen by feel and a cap on bytes chosen by feel drift apart,
// and when they do the page loses a collection it was told it could have: a 5 000-card grid measures
// 761 bytes a card, which is 3.81 MB — so a flat 4 MB body limit would have refused the write while
// the store was still accepting cards, and one more field's worth of title text would have closed the
// gap entirely. `MAX_CARD_BYTES` is that measurement with room to spare, so the two limits move
// together.
const MAX_BODY_BYTES = MAX_CARDS * MAX_CARD_BYTES;
// "Select all" on a big profile is one write, and a page that batches its ticks could plausibly send
// a thousand at once. Past the grid's own size the request is refused rather than silently
// half-applied, because a page that got a refusal knows to send less.
const MAX_UPDATES = MAX_CARDS;

/**
 * Answers one collection request against the single grid.
 */
export function createCollectionHandler({ store = collectionStore } = {}) {
  return async function handleCollection(request, response) {
    switch (request.method) {
      case "GET":
        return sendJson(response, { clips: store.get() });

      case "POST": {
        const body = await readJsonBody(request, { maxBytes: MAX_BODY_BYTES });
        const op = body?.op;

        if (op === "add") {
          if (!Array.isArray(body.clips)) {
            return sendError(response, 400, 'expected a JSON body like {"op":"add","clips":[…]}');
          }
          // Echo what the grid holds now, not what was sent: cards that failed sanitisation were
          // dropped and clips already on the grid were skipped, and a page that adopts the server's
          // answer rather than its own intent can't drift from it. `dropped` is how many valid clips
          // the card cap refused — the page tells the user, because losing the tail of a big list
          // silently looks like the clips vanished.
          const { cards, added, dropped } = store.addClips(body.clips, { at: body.at === "start" ? "start" : "end" });
          const payload = { clips: cards };
          if (added) payload.added = added;
          if (dropped) payload.dropped = dropped;
          return sendJson(response, payload);
        }

        if (op === "remove") {
          if (!Array.isArray(body.links)) {
            return sendError(response, 400, 'expected a JSON body like {"op":"remove","links":[…]}');
          }
          const { cards, removed } = store.removeClips(body.links);
          return sendJson(response, removed ? { clips: cards, removed } : { clips: cards });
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
          return sendJson(response, result[key] ? { clips: result.cards, [key]: result[key] } : { clips: result.cards });
        }

        // An unknown or missing `op` is refused rather than treated as a no-op: a page that got a 400
        // here knows its write didn't land, and can say so, rather than showing a change the server
        // never made.
        return sendError(response, 400, 'expected {"op":"add"|"remove"|"select"|"sizes", …}');
      }

      case "DELETE": {
        // Cancelled *before* the grid is emptied, and both halves are synchronous, so nothing can land
        // in between: a job whose write was already in flight has its clips cleared with everything
        // else. What happens to a job that wakes up afterwards differs by kind, and the difference is
        // deliberate. The walk and the size pass only ever *stamp* a card that is already on the grid,
        // so a late answer is a no-op. A lookup is the one job that *inserts*, so cancelling it also
        // sets `job.discard`, which makes its in-flight scrapes throw the answer away instead of
        // adding a deleted clip back to the empty grid (see `flushBuffer` in jobs/lookup-jobs.js).
        // Emptying the grid first would leave a real window open for that insert, so the order stays.
        cancelRunningJobs();
        cancelRunningLookupJobs();
        cancelRunningSizeJobs();
        // The Retry offer names clips that were on this grid. Once the grid is empty they're gone, so
        // the button would be offering to re-download tiles the user just deleted — and a page that
        // re-reads it after the clear would put them straight back.
        clearRetryOffer();
        store.clear();
        // A job is only ever worth its requests while the grid it writes into still holds those
        // clips. Once the user has emptied it, every clip page, Medal page and CDN probe still to be
        // made is spent on a card that no longer exists, so the clear stops the jobs rather than
        // leaving them to notice.
        //
        // It has to be the server that does this. A page only cancels a job it *owns*, and the tab
        // that started one may be closed, or may be a second tab that never sees this clear at all.
        // Each module logs the jobs it stops, so there's nothing to add here beyond calling them.
        return sendJson(response, { clips: [] });
      }

      default:
        // The router answers a wrong method with a 405 before reaching here; this is only reachable
        // if the table and this switch drift apart, which is a bug worth naming rather than hiding.
        return sendError(response, 405, "method not allowed");
    }
  };
}

export const handleCollection = createCollectionHandler();
