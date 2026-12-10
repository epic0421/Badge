// POST /metadata  { urls: [...] }  ->  a stream of clip records, one per link.
//
// Scraping a clip's page is the slow part of adding pasted links, and the slowest link in a
// paste used to hold up the whole list appearing. Results now stream back as newline-delimited
// JSON, one line per clip as it resolves, so the browser can start adding clips immediately:
//
//   {"i":0,"username":"…","title":"…","url":"…","thumbnail":"…"}
//
// `i` is the index into the urls that were sent, so the browser can restore the original order
// (which controls where clips land in the collection) even though lines arrive out of order.

import { scrapeClip } from "../medal/clip.js";
import { readJsonBody, sendError, openNdjsonStream } from "../http/helpers.js";
import { runPool } from "../utils/concurrency.js";

const MAX_LINKS_PER_REQUEST = 500;
const MAX_PARALLEL_SCRAPES = 20;

export async function handleMetadata(request, response) {
  const body = await readJsonBody(request, {
    validate: (value) => Array.isArray(value?.urls),
  });

  if (!body) {
    sendError(response, 400, 'Expected a JSON body like {"urls": ["https://medal.tv/…"]}.');
    return;
  }

  // Anything past the cap is dropped rather than rejected: a paste that's a little too big
  // still works, and the browser's own dedup means the extras were mostly repeats anyway.
  const links = body.urls.slice(0, MAX_LINKS_PER_REQUEST).map((link) => String(link ?? ""));

  openNdjsonStream(response);

  let cancelled = false;
  response.on("close", () => {
    cancelled = true;
  });

  let nextIndex = 0;

  async function worker() {
    while (!cancelled && nextIndex < links.length) {
      const index = nextIndex++;
      const clip = await scrapeClip(links[index]);
      if (cancelled || response.writableEnded) return;
      // `i` first so the browser can key on it even if it stops reading mid-line.
      response.write(`${JSON.stringify({ i: index, ...clip })}\n`);
    }
  }

  await runPool(links.length, MAX_PARALLEL_SCRAPES, worker);
  response.end();
}
