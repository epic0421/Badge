// Turning pasted clip links into clip records (POST /metadata).
//
// Scraping is the slow part of adding pasted links, so the endpoint streams one record per line as
// each clip resolves rather than answering once at the end. That lets the page draw clips while the
// rest are still being looked up.
//
// The server caps a request at 500 links and drops anything past the cap rather than rejecting it.
// A paste can easily be bigger than that, so the batching here is what stops the tail of a large
// paste from vanishing without a word.

import { readNdjson } from "../lib/ndjson.js";

// Matches the server's cap (src/routes/clips.js).
export const MAX_LINKS_PER_REQUEST = 500;

/**
 * Scrapes `links`, resolving to the clip records in the order the links were given.
 *
 * Records are collected by index rather than pushed, because the order a paste arrived in is what
 * decides where its clips land in the collection — and the stream answers out of order. Each batch
 * is indexed against its own slice and written back at its true offset, so the ordering survives
 * the batching too.
 *
 * A link whose line never arrived (Medal didn't know the clip, or the stream died) stays a hole,
 * which `addClips` skips and the caller counts as not-found.
 */
export async function fetchClipInfo(links, { signal } = {}) {
  const results = new Array(links.length);

  for (let start = 0; start < links.length; start += MAX_LINKS_PER_REQUEST) {
    if (signal?.aborted) break;
    const batch = links.slice(start, start + MAX_LINKS_PER_REQUEST);

    const response = await fetch("/metadata", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ urls: batch }),
      signal,
    });
    // A non-2xx comes back as plain text, so parsing it as JSON would throw a confusing
    // SyntaxError instead of telling the user what actually went wrong.
    if (!response.ok) throw new Error(await response.text().catch(() => `HTTP ${response.status}`));

    await readNdjson(response, (record) => {
      if (Number.isInteger(record.i) && record.i >= 0 && record.i < batch.length) results[start + record.i] = record;
    });
  }

  return results.filter(Boolean);
}
