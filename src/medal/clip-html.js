// @ts-check

import { isCdnUrl, isMedalFetchUrl, isUsableVideoUrl } from "../../shared/medal-links.js";
import { drainBody } from "../utils/response.js";
import { USER_AGENT } from "../config.js";

/** @typedef {{ username: string, title: string, game: string, date: string, url: string, thumbnail: string }} PageClip */

const MAX_REDIRECTS = 5;
const PAGE_TIMEOUT_MS = 15_000;

/** All objects found in the page's ld+json blocks, including ones nested in arrays / @graph. */
/**
 * @param {string} html
 * @returns {any[]}
 */
function readJsonLdObjects(html) {
  const blocks = [...html.matchAll(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)];
  /** @type {any[]} */
  const objects = [];

  /** @param {any} value */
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
    }
  }
  return objects;
}

/** @param {any} value */
const firstOf = (value) => (Array.isArray(value) ? value[0] : value);

/**
 * Strategy: JSON-LD. Carries the real uploader, title, game and upload date.
 *
 * @param {string} html
 * @returns {PageClip | null}
 */
export function fromJsonLd(html) {
  const video = readJsonLdObjects(html).find((object) => object.contentUrl);
  if (!video) return null;

  const author = firstOf(video.author);
  const keywords = Array.isArray(video.keywords) ? video.keywords.join(",") : String(video.keywords ?? "");
  const thumbnail = firstOf(video.thumbnailUrl);
  const contentUrl = firstOf(video.contentUrl);

  return {
    username: (typeof author === "string" ? author : author?.name) || "Unknown",
    title: video.name && video.name !== "Medal" ? video.name : "Unknown",
    game: keywords.split(",")[0].trim() || "Unknown",
    date: video.uploadDate || "",
    url: isUsableVideoUrl(contentUrl) ? contentUrl : "",
    thumbnail: (typeof thumbnail === "string" ? thumbnail : thumbnail?.url) || "",
  };
}

/**
 * Decodes the entities a meta tag's `content` can hold.
 *
 * The named set is what a hand-written tag uses; the numeric forms are what a framework writes. React
 * escapes an apostrophe as `&#x27;` and a title full of them arrives with the entities showing, which
 * is the whole reason this isn't just the five named ones. Hex and decimal are both real — Medal has
 * emitted each — and a code point `String.fromCodePoint` would reject is left as the literal text
 * rather than throwing, because a broken entity in a title is not a reason to lose the clip.
 *
 * One pass, so `&amp;quot;` becomes the literal `&quot;` and not `"`: an escaped ampersand is not
 * supposed to re-escape the text after it, which is the mistake a "`&amp;` last" chain makes.
 */
/** @type {Record<string, string>} */
const NAMED_ENTITIES = { quot: '"', "#34": '"', "#39": "'", apos: "'", lt: "<", gt: ">", "#38": "&", amp: "&" };

/** @param {string} text */
function decodeHtmlEntities(text) {
  return String(text).replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (/** @type {string} */ match, /** @type {string} */ body) => {
    const lower = body.toLowerCase();
    if (lower[0] !== "#") return Object.hasOwn(NAMED_ENTITIES, lower) ? NAMED_ENTITIES[lower] : match;
    const code = lower[1] === "x" ? parseInt(lower.slice(2), 16) : parseInt(lower.slice(1), 10);
    if (!Number.isFinite(code) || code < 1 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return match;
    return String.fromCodePoint(code);
  });
}

/** Value of `<meta property="NAME" content="...">`, with the attributes in either order. */
/**
 * @param {string} html
 * @param {string} name
 */
function readMeta(html, name) {
  // Quoted values can contain the other quote character and `>`, so keep each complete tag intact.
  const tags = html.match(/<meta\b(?:[^>"']+|"[^"]*"|'[^']*')*>/gi) ?? [];
  for (const tag of tags) {
    let matches = false;
    let content = "";
    for (const attribute of tag.matchAll(/([^\s=/>]+)\s*=\s*(["'])([\s\S]*?)\2/g)) {
      const key = attribute[1].toLowerCase();
      if ((key === "property" || key === "name") && attribute[3].toLowerCase() === name.toLowerCase()) {
        matches = true;
      }
      if (key === "content") content = attribute[3];
    }
    if (matches) return decodeHtmlEntities(content);
  }
  return "";
}

/**
 * Follow redirects (manual, so every hop can be inspected) until we land on the CDN.
 *
 * `og:video` is a url that came out of a Medal page, so it is not trusted: the value is whatever the
 * page said, and every hop it names is a host this server would fetch from. Each hop therefore has
 * to be https on a Medal host — `medal.tv` itself, since `og:video` is usually one of their redirect
 * endpoints, or `cdn.medal.tv`, which is where the file has to end up. Anything else ends the walk
 * rather than being followed, and the caller treats a walk that never reached the CDN as "no url".
 *
 * Without the per-hop check, a hostile or compromised page could point `og:video` at any host and
 * this server would fetch from it and follow its redirects anywhere — which is exactly what
 * docs/security.md promises never happens.
 *
 * Every hop that isn't the answer is drained: an unread response holds its socket open until it
 * times out, and a chain of them parks a socket per hop.
 */
/** @param {string} url @param {{ signal?: AbortSignal }} [options] */
async function resolveToCdn(url, { signal } = {}) {
  let current = url;
  for (let hop = 0; hop < MAX_REDIRECTS; hop++) {
    if (signal?.aborted || !isMedalFetchUrl(current)) return null;
    const response = await fetch(current, {
      headers: { "user-agent": USER_AGENT },
      redirect: "manual",
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(PAGE_TIMEOUT_MS)])
        : AbortSignal.timeout(PAGE_TIMEOUT_MS),
    });
    const location = response.headers.get("location");
    if (response.status >= 300 && response.status < 400 && location) {
      await drainBody(response, { signal });
      try {
        current = new URL(location, current).href;
      } catch {
        return null;
      }
      continue;
    }
    if (!response.ok) {
      await drainBody(response, { signal });
      return null;
    }
    await drainBody(response, { signal });
    break;
  }
  return !signal?.aborted && isCdnUrl(current) && isMedalFetchUrl(current) ? current : null;
}

/**
 * Strategy: Open Graph tags. The weakest source — it has no uploader, game or date — but it
 * survives markup changes the JSON-LD doesn't.
 */
/**
 * @param {string} html
 * @param {{ signal?: AbortSignal }} [options]
 * @returns {Promise<PageClip | null>}
 */
async function fromMetaTags(html, { signal } = {}) {
  const raw = readMeta(html, "og:video:secure_url") || readMeta(html, "og:video:url") || readMeta(html, "og:video");
  if (!raw || signal?.aborted) return null;

  const url = (isCdnUrl(raw) && isMedalFetchUrl(raw)) ? raw : await resolveToCdn(raw, { signal });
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
/**
 * @param {string} html
 * @param {{ signal?: AbortSignal }} [options]
 * @returns {Promise<PageClip | null>}
 */
export async function extractClip(html, { signal } = {}) {
  for (const strategy of [fromJsonLd, fromMetaTags]) {
    if (signal?.aborted) return null;
    try {
      const clip = await strategy(html, { signal });
      if (signal?.aborted) return null;
      if (clip?.url) return clip;
    } catch {
    }
  }
  return null;
}

/** A short description of what we got, for the error log. */
/**
 * @param {Response} response
 * @param {string} html
 */
export function describePage(response, html) {
  const title = html.match(/<title[^>]*>([^<]*)/i)?.[1]?.trim() ?? "(no title)";
  return `HTTP ${response.status}, ${html.length} bytes, title "${title}"`;
}
