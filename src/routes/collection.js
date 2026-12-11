// GET    /collection                       -> the cards on screen
// PUT    /collection  { clips: [...] }     -> replace them
// PATCH  /collection  { updates: [...] }   -> tick/untick, without a full rewrite
// PATCH  /collection  { cards: [...] }     -> update those cards, without a full rewrite
// DELETE /collection                       -> empty them
//
// The grid the page shows, held on the server so it survives a reload and appears in a tab that was
// never there. ../collection/store.js explains why the server is the right place for it.
//
//   {"clips":[…]}   the stored cards, in the order the page sent them
//   {"clips":[]}    the grid is empty (a fresh instance, or right after a clear)
//
// There is one grid and no identity: the app has no login and binds to loopback by default, so the
// reach of the port is already the reach of the grid. Keying it per browser would only separate two
// browsers on one machine, and cost a cookie, a per-client cap and an idle sweep to keep.
//
// `PUT` replaces wholesale and `PATCH` only touches `selected` or whole cards, because those are the
// writes the page actually makes — "this is the grid", "this clip is ticked", "these few clips
// learned their size". There is no general merge, and that's deliberate: a merge would have to guess
// whether a card missing from a write meant "removed" or "not sent yet", and guessing wrong is how a
// clip silently disappears from somebody's list.

import { readJsonBody, sendError, sendJson } from "../http/helpers.js";
import { collectionStore, MAX_CARDS } from "../collection/store.js";
import { MAX_CARD_BYTES } from "../collection/cards.js";
import { cancelRunningJobs } from "../jobs/link-jobs.js";

// Derived, not picked. A cap on cards chosen by feel and a cap on bytes chosen by feel drift apart,
// and when they do the page loses a collection it was told it could have: a 5 000-card grid measures
// 761 bytes a card, which is 3.81 MB — so a flat 4 MB body limit would have refused the write while
// the store was still accepting cards, and one more field's worth of title text would have closed the
// gap entirely. `MAX_CARD_BYTES` is that measurement with room to spare, so the two limits move
// together.
const MAX_BODY_BYTES = MAX_CARDS * MAX_CARD_BYTES;
// Ticking "select all" on a big profile is one write per visible change, and a page that batches
// them could plausibly send a thousand at once. Past this the request is refused rather than
// silently half-applied, because a page that got a refusal knows to fall back to a full `PUT`.
const MAX_UPDATES = MAX_CARDS;

/**
 * Answers one collection request against the single grid.
 */
export function createCollectionHandler({ store = collectionStore } = {}) {
  return async function handleCollection(request, response) {
    switch (request.method) {
      case "GET":
        return sendJson(response, { clips: store.get() });

      case "PUT": {
        const body = await readJsonBody(request, { maxBytes: MAX_BODY_BYTES });
        if (!body || !Array.isArray(body.clips)) {
          return sendError(response, 400, 'expected a JSON body like {"clips": […]}');
        }
        // Echo what was kept, not what was sent: cards that failed sanitisation were dropped, and a
        // page that adopted the server's answer rather than its own intent can't drift from it.
        // `dropped` is how many valid clips the card cap cut off the end — the page tells the user,
        // because losing the tail of a big list silently looks like the clips vanished.
        const { cards, dropped } = store.set(body.clips);
        return sendJson(response, dropped ? { clips: cards, dropped } : { clips: cards });
      }

      case "PATCH": {
        const body = await readJsonBody(request, { maxBytes: MAX_BODY_BYTES });
        // Two shapes, one verb: `updates` changes only `selected`, `cards` replaces whole cards.
        // The second exists for the write a page makes as it's being torn down — it can't afford the
        // grid, so it sends the handful of clips whose size or link landed late. See store.mergeCards.
        if (Array.isArray(body?.cards)) {
          if (body.cards.length > MAX_UPDATES) {
            return sendError(response, 413, "Too many cards at once.");
          }
          const merged = store.mergeCards(body.cards);
          // An empty grid has nothing to merge into, which means the page's view and the server's
          // have diverged. 404 rather than a silent no-op, so the page pushes its whole grid.
          if (!merged) return sendError(response, 404, "That collection is gone. Send it again.");
          return sendJson(response, { clips: merged });
        }
        if (!body || !Array.isArray(body.updates)) {
          return sendError(response, 400, 'expected a JSON body like {"updates": [{"link":…,"selected":…}]}');
        }
        if (body.updates.length > MAX_UPDATES) {
          return sendError(response, 413, "Too many selection updates at once.");
        }
        const cards = store.patchSelection(body.updates);
        if (!cards) return sendError(response, 404, "That collection is gone. Send it again.");
        return sendJson(response, { clips: cards });
      }

      case "DELETE": {
        store.clear();
        // A walk is only ever worth its clip pages while the grid it writes into still holds those
        // clips. Once the user has emptied it, every page still to be fetched is spent on a card that
        // no longer exists, so the clear stops the walks rather than leaving them to notice.
        //
        // It has to be the server that does this. A page only cancels a walk it *owns*, and the tab
        // that started one may be closed, or may be a second tab that never sees this clear at all.
        // `cancelJob` logs each walk it stops, so there's nothing to add here beyond calling it.
        cancelRunningJobs();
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
