// GET    /collection                       -> the cards this browser is looking at
// PUT    /collection  { clips: [...] }     -> replace them
// PATCH  /collection  { updates: [...] }   -> tick/untick, without a full rewrite
// DELETE /collection                       -> empty them
//
// The grid the page shows, held on the server so it survives a reload and appears in a tab that was
// never there. The page used to keep this in web storage and copy it between tabs; see
// ../collection/store.js for why that was the wrong place for it.
//
//   {"clips":[…]}   the stored cards, in the order the page sent them
//   {"clips":[]}    this browser has nothing stored (the normal answer on a fresh browser)
//
// Every reply mints the identity cookie when the request didn't carry a usable one, which is what
// makes the whole thing work without a login: the first `GET` of a new browser is what gives it a
// collection to have.
//
// `PUT` replaces wholesale and `PATCH` only touches `selected`, because those are the two writes the
// page actually makes — "this is the grid" and "this clip is ticked". There is no merge, and that's
// deliberate: a merge would have to guess whether a card missing from a write meant "removed" or
// "not sent yet", and guessing wrong is how a clip silently disappears from somebody's list.

import { readJsonBody, sendError, sendJson } from "../http/helpers.js";
import { collectionStore, MAX_CARDS } from "../collection/store.js";
import { clientCookie, newClientId, readClientId } from "../collection/identity.js";

// A card is a few hundred bytes once truncated, so the cap on cards is comfortably under this.
const MAX_BODY_BYTES = 4_000_000;
// Ticking "select all" on a big profile is one write per visible change, and a page that batches
// them could plausibly send a thousand at once. Past this the request is refused rather than
// silently half-applied, because a page that got a refusal knows to fall back to a full `PUT`.
const MAX_UPDATES = MAX_CARDS;

/**
 * Answers one collection request, and sets the identity cookie when this browser doesn't have one.
 *
 * The cookie is written on *every* reply rather than only on `GET`, because the page's first contact
 * with the collection isn't necessarily a read — a page that reloaded into a running save pushes its
 * grid with a `PUT` before it ever asks. A `Set-Cookie` on a write is as good as on a read, and
 * doing it in one place is what stops the two paths disagreeing about who they're talking to.
 */
export function createCollectionHandler({ store = collectionStore } = {}) {
  return async function handleCollection(request, response) {
    let id = readClientId(request);
    if (!id) {
      id = newClientId();
      response.setHeader("set-cookie", clientCookie(id));
    }

    switch (request.method) {
      case "GET":
        return sendJson(response, { clips: store.get(id) ?? [] });

      case "PUT": {
        const body = await readJsonBody(request, { maxBytes: MAX_BODY_BYTES });
        if (!body || !Array.isArray(body.clips)) {
          return sendError(response, 400, 'expected a JSON body like {"clips": […]}');
        }
        // Echo what was kept, not what was sent: cards that failed sanitisation were dropped, and a
        // page that adopted the server's answer rather than its own intent can't drift from it.
        return sendJson(response, { clips: store.set(id, body.clips) });
      }

      case "PATCH": {
        const body = await readJsonBody(request, { maxBytes: MAX_BODY_BYTES });
        if (!body || !Array.isArray(body.updates)) {
          return sendError(response, 400, 'expected a JSON body like {"updates": [{"link":…,"selected":…}]}');
        }
        if (body.updates.length > MAX_UPDATES) {
          return sendError(response, 413, "Too many selection updates at once.");
        }
        const cards = store.patchSelection(id, body.updates);
        // Nothing stored means nothing to patch. 404 rather than a silent no-op, so the page can
        // push its whole grid instead of wondering why its tick went nowhere.
        if (!cards) return sendError(response, 404, "That collection is gone. Send it again.");
        return sendJson(response, { clips: cards });
      }

      case "DELETE":
        store.clear(id);
        return sendJson(response, { clips: [] });

      default:
        // The router answers a wrong method with a 405 before reaching here; this is only reachable
        // if the table and this switch drift apart, which is a bug worth naming rather than hiding.
        return sendError(response, 405, "method not allowed");
    }
  };
}

export const handleCollection = createCollectionHandler();
