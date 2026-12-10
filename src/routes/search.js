// POST /search  { query: "rocket league" }  ->  { clips, error }
//
// Medal's own search, which is the only way to find clips by title without already knowing
// whose profile they're on. `GET /api/search?q=…` answers with several kinds of result at once
// (content, users, categories, tags, …); we only want the clips, so everything else is dropped.
//
// The records it returns are the same shape the profile feed gives, so they go through the same
// mapping — which leaves a disguised clip without its url, for the browser to fill in via
// POST /resolve exactly as it does for a profile.

import { readJsonBody, sendJson, sendError } from "../http/helpers.js";
import { toClip } from "../medal/records.js";
import { createSession, apiGet, releaseSession } from "../medal/guest-session.js";
import { createLogger } from "../log.js";

const log = createLogger("medal");

// Medal caps a search page at 50 clips and ignores anything larger. Enough to fill a screen of
// results without the user having to page through.
const MAX_RESULTS = 50;
// A one-letter query is mostly noise and costs a Medal request for it, so it's refused outright
// rather than searched.
const MIN_QUERY_LENGTH = 2;

/**
 * Clips matching `query`, newest-first as Medal ranks them. Never throws.
 */
async function searchClips(query) {
  const empty = { clips: [], error: "" };
  const term = String(query ?? "").trim();

  if (term.length < MIN_QUERY_LENGTH) return { ...empty, error: `Type at least ${MIN_QUERY_LENGTH} characters.` };

  const session = createSession();
  try {
    const path = `search?q=${encodeURIComponent(term)}&limit=${MAX_RESULTS}`;
    const response = await apiGet(path, session);
    if (!response.ok) return { ...empty, error: "Search failed — please try again." };

    const found = await response.json();
    const clips = (Array.isArray(found?.content) ? found.content : []).map(toClip);
    return { clips, error: "" };
  } catch (error) {
    log.warn("search failed", { query: term, error: error.message });
    return { ...empty, error: "Couldn't reach Medal — please try again." };
  } finally {
    releaseSession(session);
  }
}

export async function handleSearch(request, response) {
  const body = await readJsonBody(request, {
    validate: (value) => typeof value?.query === "string",
  });

  if (!body) {
    sendError(response, 400, 'Expected a JSON body like {"query": "rocket league"}.');
    return;
  }

  sendJson(response, await searchClips(body.query));
}
