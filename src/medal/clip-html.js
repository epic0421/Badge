// Pulling clip data out of a Medal clip *page*.
//
// Medal's markup shifts over time, so the page is read two ways and the first that yields a
// video url wins: the JSON-LD block (schema.org VideoObject), then the Open Graph meta tags.
// The API path in ./clip.js doesn't need any of this and is tried before either.

import { isCdnUrl } from "../../shared/medal-links.js";
import { USER_AGENT } from "../config.js";

const MAX_REDIRECTS = 5;
const PAGE_TIMEOUT_MS = 15_000;

/** All objects found in the page's ld+json blocks, including ones nested in arrays / @graph. */
function readJsonLdObjects(html) {
  const blocks = [...html.matchAll(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)];
  const objects = [];

  const collect = (value) => {
    if (Array.isArray(value)) value.forEach(collect);
    else if (value && typeof value === "object") {
      objects.push(value);
      collect(value["@graph"]);
    }
  };

  for (const [, json] of blocks) {
    try {
      collect(JSON.parse(json));
    } catch {
      /* ignore a block that isn't valid JSON */
    }
  }
  return objects;
}

const firstOf = (value) => (Array.isArray(value) ? value[0] : value);

/** Strategy: JSON-LD. Carries the real uploader, title, game and upload date. */
export function fromJsonLd(html) {
  const video = readJsonLdObjects(html).find((object) => object.contentUrl);
  if (!video) return null;

  const author = firstOf(video.author);
  const keywords = Array.isArray(video.keywords) ? video.keywords.join(",") : String(video.keywords ?? "");
  const thumbnail = firstOf(video.thumbnailUrl);
  // contentUrl is a bare string for most clips but an array when Medal lists several renditions;
  // left as-is it would flow out as an array and every later string test would pass on it.
  const contentUrl = firstOf(video.contentUrl);

  return {
    username: (typeof author === "string" ? author : author?.name) || "Unknown",
    title: video.name && video.name !== "Medal" ? video.name : "Unknown",
    game: keywords.split(",")[0].trim() || "Unknown",
    date: video.uploadDate || "",
    url: typeof contentUrl === "string" ? contentUrl : "",
    thumbnail: (typeof thumbnail === "string" ? thumbnail : thumbnail?.url) || "",
  };
}

function decodeHtmlEntities(text) {
  return text
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&"); // last, so "&amp;quot;" isn't double-decoded
}

/** Value of `<meta property="NAME" content="...">`, with the attributes in either order. */
function readMeta(html, name) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const nameFirst = new RegExp(`<meta[^>]*(?:property|name)=["']${escaped}["'][^>]*content=["']([^"']*)["']`, "i");
  const contentFirst = new RegExp(`<meta[^>]*content=["']([^"']*)["'][^>]*(?:property|name)=["']${escaped}["']`, "i");

  const match = html.match(nameFirst) || html.match(contentFirst);
  return match ? decodeHtmlEntities(match[1]) : "";
}

/** Follow redirects (manual, so we can inspect each hop) until we land on the CDN. */
async function resolveToCdn(url) {
  let current = url;
  for (let hop = 0; hop < MAX_REDIRECTS; hop++) {
    const response = await fetch(current, {
      headers: { "user-agent": USER_AGENT },
      redirect: "manual",
      signal: AbortSignal.timeout(PAGE_TIMEOUT_MS),
    });
    const location = response.headers.get("location");
    if (response.status >= 300 && response.status < 400 && location) {
      current = new URL(location, current).href;
      continue;
    }
    break;
  }
  return isCdnUrl(current) ? current : null;
}

/**
 * Strategy: Open Graph tags. The weakest source — it has no uploader, game or date — but it
 * survives markup changes the JSON-LD doesn't.
 */
async function fromMetaTags(html) {
  const raw = readMeta(html, "og:video:secure_url") || readMeta(html, "og:video:url") || readMeta(html, "og:video");
  if (!raw) return null;

  // og:video is often a medal.tv redirect endpoint rather than a direct file, and only the CDN
  // may be fetched, so follow it to the real video URL (and bail if it never lands there).
  const url = isCdnUrl(raw) ? raw : await resolveToCdn(raw);
  if (!url) return null;

  return {
    username: "Unknown",
    title: readMeta(html, "og:title") || "Unknown",
    game: "Unknown",
    date: "",
    url,
    thumbnail: readMeta(html, "og:image"),
  };
}

/** Try each page strategy in turn; the first that produces a video url wins. */
export async function extractClip(html) {
  for (const strategy of [fromJsonLd, fromMetaTags]) {
    try {
      const clip = await strategy(html);
      if (clip?.url) return clip;
    } catch {
      /* this strategy didn't fit the page; try the next one */
    }
  }
  return null;
}

/** A short description of what we got, for the error log. */
export function describePage(response, html) {
  const title = html.match(/<title[^>]*>([^<]*)/i)?.[1]?.trim() ?? "(no title)";
  return `HTTP ${response.status}, ${html.length} bytes, title "${title}"`;
}
