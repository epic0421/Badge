// @ts-check
// One small shape for "ask the server something and read its answer", shared by the poller, the two
// job starters and the two writers that have to survive a page going away.
//
// The point isn't to wrap `fetch`; it's that the three cases a page has to tell apart are easy to
// confuse when each call site spells them out again. A server that answered with an error message,
// a server that said "I've never heard of that job", and a request that never got an answer at all
// need three different things drawn on screen, and reading them off `response.ok` at each call site
// is how one of them ends up reported as another.

/**
 * The largest body the browser will still finish after the page is gone.
 *
 * The real budget is 64 KiB per origin, shared by every keepalive request the page has outstanding,
 * and the browser *fails* (it does not downgrade) a request over it — so the margin is for the headers
 * and for a second write racing the first. Both writers here are made of small operations or a
 * moderate paste, so nearly everything fits; what doesn't is sent without the flag rather than not at
 * all, because a request that might arrive beats one that's guaranteed to be dropped.
 */
export const KEEPALIVE_BODY_BUDGET_BYTES = 60_000;

/**
 * Fetches `url` and reads the answer.
 *
 * Returns one of:
 *   `{ status, value }`            — the server answered with JSON.
 *   `{ status, notFound: true }`   — `404`, which is this API's documented answer to "how is that
 *                                     job doing?" when it has finished and been forgotten. It's a
 *                                     real answer rather than a failure, so it's reported apart.
 *   `{ status, message }`          — the server answered, and said why not. `message` is its text.
 *   `null`                         — no answer at all (offline, DNS, aborted). Nothing to show
 *                                     beyond "couldn't reach the server".
 *
 * `fetchImpl` is passed in rather than used directly so the timing behaviour built on this can be
 * tested without a network.
 *
 * The three answered shapes share one record type with optional fields, because that's how callers
 * read them: they ask for the field they care about rather than branching on which variant it is.
 *
 * @typedef {{ status: number, value?: any, notFound?: boolean, message?: string }} JsonAnswer
 */

/**
 * @param {(url: string, init?: RequestInit) => Promise<Response>} fetchImpl
 * @param {string} url
 * @param {RequestInit} [init]
 * @returns {Promise<JsonAnswer | null>}
 */
export async function requestJson(fetchImpl, url, init) {  /** @type {Response} */
  let response;
  try {
    response = await fetchImpl(url, init);
  } catch (error) {
    // An abort is the caller having walked away; everything else is the server being unreachable.
    // Both mean "no answer", and the caller that aborted has already stopped listening.
    if (error instanceof Error && error.name === "AbortError") return null;
    return null;
  }

  if (response.status === 404) return { status: 404, notFound: true };

  const text = await response.text().catch(() => "");
  if (!response.ok) return { status: response.status, message: text || `HTTP ${response.status}` };

  try {
    return { status: response.status, value: text ? JSON.parse(text) : {} };
  } catch {
    return { status: response.status, message: text || "The server did not answer with JSON." };
  }
}
