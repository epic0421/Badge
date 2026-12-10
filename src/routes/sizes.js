// POST /sizes  { urls: ["https://cdn.medal.tv/...", ...] }  ->  a stream of size results.
//
// The collection's "127 MB" total needs each clip's file size, and Medal's API doesn't
// report one — the only way to get it is to ask the CDN (see ../cdn/size.js). Doing that from
// the browser is slow: the browser will only hold a handful of HTTP/1.1 connections to us, so
// a 137-clip profile trickles through four at a time and each probe pays for a
// browser→server→CDN round trip. Asking us instead lets the probes run many-wide straight to
// the CDN, which measured ~10x faster on a full profile.
//
// Results stream back as newline-delimited JSON, one line per clip as it resolves, so the
// totals start climbing immediately instead of waiting for the slowest probe:
//
//   {"i":0,"bytes":43637588}
//   {"i":1,"bytes":8416199}
//
// `i` is the index into the urls that were sent, so the browser can match a size to its
// clip without the two ends agreeing on order. `bytes` is 0 when the size is unknown.

import { isAllowedVideoUrl } from "../cdn/client.js";
import { probeSize } from "../cdn/size.js";
import { readJsonBody, sendError, openNdjsonStream } from "../http/helpers.js";
import { runPool } from "../utils/concurrency.js";

// Wide enough to saturate the CDN round trip; past this the extra sockets stop paying off.
const MAX_PARALLEL_PROBES = 32;
const MAX_URLS_PER_REQUEST = 5000;
// A signed CDN url runs ~250 characters, so 5000 of them is comfortably over 1MB.
const MAX_BODY_BYTES = 4_000_000;

/**
 * Probes every url and writes each result the moment it lands. Stops early if the browser
 * disconnects — a page that went away has no use for the rest of the answers.
 */
export async function handleSizes(request, response) {
  const body = await readJsonBody(request, {
    maxBytes: MAX_BODY_BYTES,
    validate: (value) => Array.isArray(value?.urls),
  });

  if (!body) {
    sendError(response, 400, 'expected a JSON body like {"urls": ["https://cdn.medal.tv/…"]}');
    return;
  }

  const targets = body.urls.slice(0, MAX_URLS_PER_REQUEST).map((url) => String(url ?? ""));

  openNdjsonStream(response);

  let cancelled = false;
  // One controller for the whole request: a page that went away has no use for the rest of the
  // answers, and a probe that hasn't started yet shouldn't pay for a clip it will never report.
  const controller = new AbortController();
  response.on("close", () => {
    cancelled = true;
    controller.abort();
  });

  let nextIndex = 0;

  async function worker() {
    while (!cancelled && nextIndex < targets.length) {
      const index = nextIndex++;
      // Anything that isn't a Medal CDN link gets a free "unknown" rather than being fetched.
      const bytes = isAllowedVideoUrl(targets[index]) ? await probeSize(targets[index], controller.signal) : 0;
      if (cancelled || response.writableEnded) return;
      response.write(`{"i":${index},"bytes":${bytes}}\n`);
    }
  }

  await runPool(targets.length, MAX_PARALLEL_PROBES, worker);
  response.end();
}
