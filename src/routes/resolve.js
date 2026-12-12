// POST /resolve  { links: ["https://medal.tv/...", ...] }  ->  a stream of resolved clip urls.
//
// A profile read hands back titles, thumbnails and clip links immediately, but the actual video
// file of a "disguised" clip costs a whole clip page (~285 KB) against a rate limit of roughly
// seven a second. Resolving a 1000-clip profile up front therefore took three minutes of dead
// air, which is what this endpoint replaces: the browser asks for the links it wants and paints
// them in as they arrive.
//
// It doubles as the fix for stale links. Medal signs its cdn.medal.tv urls, and the signature
// carries its own deadline: a content list's url is good for an hour, while one obtained from a
// clip page is good for about six. Either way a collection left open long enough stops
// downloading. The browser routes a failed clip back through here to get a fresh url and retry.
//
// One JSON object per line, flushed as soon as it's ready, so the caller can render progress without
// waiting for the slowest clip — the shape `/sizes` used to answer in before it became a job. Each line
// carries the link it belongs to rather than an index, because resolution finishes out of order and the
// caller may be asking for a mix of clips it already has and clips it doesn't.
//
//   {"link":"https://medal.tv/clips/abc","url":"https://cdn.medal.tv/…"}
//   {"link":"https://medal.tv/clips/def","url":""}

import { readJsonBody, sendError, openNdjsonStream } from "../http/helpers.js";
import { resolveLinks } from "../medal/records.js";

// A collection can only grow as large as the largest profile, and each link is ~50 bytes, so
// this comfortably fits the default 1 MB body cap while ruling out an unbounded request.
const MAX_LINKS_PER_REQUEST = 2000;

/**
 * Streams one line per link, `url` being "" when Medal won't hand the clip over.
 *
 * Resolution is the slow part and the client is the one that knows how many links it asked for,
 * so there's no summary line — the client counts the lines it has seen against its own request.
 */
export async function handleResolve(request, response) {
  const body = await readJsonBody(request, {
    validate: (value) => Array.isArray(value?.links) && value.links.every((link) => typeof link === "string"),
  });

  if (!body) {
    sendError(response, 400, 'expected a JSON body like {"links": ["https://medal.tv/clips/…"]}');
    return;
  }

  // Deduped here rather than in the browser: the same clip can arrive from two pasted links (a
  // share url and an invite url), and paying for a clip page twice is the exact cost this whole
  // endpoint exists to avoid.
  const links = [...new Set(body.links.map((link) => link.trim()).filter(Boolean))];

  if (links.length > MAX_LINKS_PER_REQUEST) {
    sendError(response, 400, `too many links (${links.length}) — the limit is ${MAX_LINKS_PER_REQUEST} per request`);
    return;
  }

  openNdjsonStream(response);

  // A reload mid-resolve would otherwise leave the walk running and every write failing;
  // stopping at the next answer means we're not paying for pages nobody is waiting for. The flag
  // alone isn't enough: resolveLinks is inside a page fetch for up to a second at a time, so the
  // signal is what actually cuts the walk short instead of letting it run out the whole list.
  let cancelled = false;
  const controller = new AbortController();
  response.on("close", () => {
    cancelled = true;
    controller.abort();
  });

  await resolveLinks(links, (link, url) => {
    if (cancelled || response.writableEnded) return;
    response.write(`${JSON.stringify({ link, url })}\n`);
  }, { signal: controller.signal });

  if (!response.writableEnded) response.end();
}
