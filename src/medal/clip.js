// @ts-check
// Reads clip info from a medal.tv link.
//
// Two ways in, tried in order of cost: Medal's public content API (one small JSON call, no
// page, and it answers essentially every clip), then the clip's web page (~290 KB of HTML,
// parsed by the strategies in ./clip-html.js). The page is only fetched when the API comes up
// short, which is what makes a pasted list of clips several times faster than fetching a page
// per link.

import fs from "node:fs";
import path from "node:path";
import { USER_AGENT, DEBUG_DIR } from "../config.js";
import { extractClip, describePage } from "./clip-html.js";
import { isoDate } from "./records.js";
import { realVideoUrl } from "./clip-url.js";
import { isMedalLink, canonicalClipUrl, clipIdFrom, isStandInUrl } from "../../shared/medal-links.js";
import { drainBody } from "../utils/response.js";
import { createLogger } from "../log.js";

const log = createLogger("medal");

// What we return for a link we couldn't read. The page treats an empty `url` as "not found".
const NOT_FOUND = { username: "", title: "", game: "", date: "", url: "", thumbnail: "", link: "" };

const REQUEST_TIMEOUT_MS = 15_000;

// `signal` is the caller's cancel button, and it is combined with our own timeout rather than
// replacing it: a job that has been cancelled should stop paying for a page it will throw away, and a
// page that simply never answers still has to die. `AbortSignal.any` keeps both triggers alive.
const fetchPage = (/** @type {string} */ url, /** @type {AbortSignal | undefined} */ signal) =>
  fetch(url, {
    headers: { "user-agent": USER_AGENT },
    signal: signal
      ? AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)])
      : AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });

/**
 * Strategy 1: Medal's public content API (no auth). Richest source: real username, game,
 * date, and a direct CDN video URL.
 *
 * The exception is a clip Medal wants to look private: it flags the record `requireLogin` and
 * swaps `contentUrl` for a stand-in of its own branding. The clip is still public, so the real
 * file is fetched separately; if that comes up empty we return null and let the page fallback
 * read the url out of the page's JSON-LD instead.
 *
 * @param {string} clipId
 * @param {AbortSignal | undefined} [signal]
 * @returns {Promise<{ username: string, title: string, game: string, date: string, url: string, thumbnail: string } | null>}
 */
async function fromApi(clipId, signal) {
  if (!clipId) return null;

  const response = await fetchPage(`https://medal.tv/api/content/${encodeURIComponent(clipId)}`, signal);
  if (!response.ok) {
    await drainBody(response);
    return null;
  }

  const data = await response.json();
  if (!data?.contentUrl) return null;

  const url = isStandInUrl(data.contentUrl) ? await realVideoUrl(clipId) : data.contentUrl;
  if (!url) return null;

  return {
    username: data.poster?.displayName || "Unknown",
    title: data.contentTitle || "Unknown",
    game: data.category?.categoryName || "Unknown",
    date: isoDate(data.created),
    url,
    thumbnail: data.thumbnailUrl || "",
  };
}

/**
 * If every strategy fails we save the page here so you can see what Medal actually sent.
 * Best-effort, and written under DEBUG_DIR (outside the app tree) so a dump of a Medal page
 * can never be served back to a browser or end up baked into the image.
 *
 * @param {string} html
 * @returns {string} the path written, or a description of why it wasn't
 */
function saveFailedPage(html) {
  const file = path.join(DEBUG_DIR, "last-failed-page.html");
  try {
    fs.mkdirSync(DEBUG_DIR, { recursive: true });
    fs.writeFileSync(file, html);
    return file;
  } catch (error) {
    return `couldn't be saved (${error instanceof Error ? error.message : String(error)})`;
  }
}

/**
 * Look up one clip. Never throws: returns NOT_FOUND on any problem.
 *
 * `signal` is the caller's cancel button. Without it a cancelled job — or a process being asked to
 * shut down — still waits out every in-flight page, which is what pushed `shutdownAllJobs` past the
 * shutdown deadline and let the process exit mid-cleanup.
 *
 * @param {string} link
 * @param {{ signal?: AbortSignal }} [options]
 * @returns {Promise<{ username: string, title: string, game: string, date: string, url: string, thumbnail: string, link: string }>}
 */
export async function scrapeClip(link, { signal } = {}) {
  if (!isMedalLink(link)) return NOT_FOUND;

  const pageUrl = canonicalClipUrl(link);

  try {
    let viaApi = null;
    try {
      viaApi = await fromApi(clipIdFrom(pageUrl), signal);
    } catch {
      /* API unreachable or malformed; the page strategies below may still work */
    }
    if (viaApi?.url) return { ...viaApi, link: pageUrl };

    // Only now is the page worth its weight.
    const response = await fetchPage(pageUrl, signal);
    const html = await response.text();

    const clip = await extractClip(html);
    if (clip) return { ...clip, link: pageUrl };

    // Three separate records rather than one: the page description is long, and the dump path is
    // the line you actually copy out of the log.
    log.error("no clip data in page", { link });
    log.error("page was", { describe: describePage(response, html) });
    log.error("saved page dump", { file: saveFailedPage(html) });
  } catch (error) {
    // A cancelled job throws here for every clip it still had in flight, and none of it is a problem
    // worth an error line — the caller asked for this.
    if (signal?.aborted) return NOT_FOUND;
    log.error("could not scrape", { link, error: error instanceof Error ? error.message : String(error) });
  }
  return NOT_FOUND;
}
