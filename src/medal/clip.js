// @ts-check

import fs from "node:fs";
import path from "node:path";
import { USER_AGENT, DEBUG_DIR } from "../config.js";
import { extractClip, describePage } from "./clip-html.js";
import { isoDate } from "./records.js";
import { realVideoUrl } from "./clip-url.js";
import { isMedalLink, canonicalClipUrl, clipIdFrom, isStandInUrl, isUsableVideoUrl } from "../../shared/medal-links.js";
import { drainBody } from "../utils/response.js";
import { createLogger } from "../log.js";
import { fetchMedal } from "./outbound.js";

const log = createLogger("medal");

const NOT_FOUND = { username: "", title: "", game: "", date: "", url: "", thumbnail: "", link: "" };

const REQUEST_TIMEOUT_MS = 15_000;

const fetchPage = (/** @type {string} */ url, /** @type {AbortSignal | undefined} */ signal) =>
  fetchMedal(url, {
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

  const url = isStandInUrl(data.contentUrl) ? await realVideoUrl(clipId, { signal }) : data.contentUrl;
  if (!isUsableVideoUrl(url)) return null;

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
    }
    if (signal?.aborted) return NOT_FOUND;
    if (viaApi?.url) return { ...viaApi, link: pageUrl };

    const response = await fetchPage(pageUrl, signal);
    if (!response.ok) {
      await drainBody(response, { signal });
      log.error("Clip page returned HTTP", { link, status: response.status });
      return NOT_FOUND;
    }
    const html = await response.text();

    const clip = await extractClip(html, { signal });
    if (signal?.aborted) return NOT_FOUND;
    if (clip) return { ...clip, link: pageUrl };

    log.error("No clip data in page", { link });
    log.error("Page description", { describe: describePage(response, html) });
    log.error("Saved failed page", { file: saveFailedPage(html) });
  } catch (error) {
    if (signal?.aborted) return NOT_FOUND;
    log.error("Could not scrape clip", { link, error: error instanceof Error ? error.message : String(error) });
  }
  return NOT_FOUND;
}
