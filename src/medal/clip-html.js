// @ts-check
// Pulling clip data out of a Medal clip *page*.
//
// Medal's markup shifts over time, so the page is read two ways and the first that yields a
// video url wins: the JSON-LD block (schema.org VideoObject), then the Open Graph meta tags.
// The API path in ./clip.js doesn't need any of this and is tried before either.

import { isCdnUrl, isMedalFetchUrl } from "../../shared/medal-links.js";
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
      /* ignore a block that isn't valid JSON */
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
// Keyed by the entity's body, without the leading `&` and the trailing `;`, which is what the
// decoder below captures. `&#34;` and `&#39;` sit here with the names because Medal writes both forms
// for the same character.
// Looked up with `Object.hasOwn`, not `??`: a bare index walks the prototype chain, so a page whose
// title held a raw `&constructor;` would hand back `Object`'s constructor instead of the text.
/** @type {Record<string, string>} */
const NAMED_ENTITIES = { quot: '"', "#34": '"', "#39": "'", apos: "'", lt: "<", gt: ">", "#38": "&", amp: "&" };

/** @param {string} text */
function decodeHtmlEntities(text) {
  return String(text).replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (/** @type {string} */ match, /** @type {string} */ body) => {
    const lower = body.toLowerCase();
    if (lower[0] !== "#") return Object.hasOwn(NAMED_ENTITIES, lower) ? NAMED_ENTITIES[lower] : match;
    const code = lower[1] === "x" ? parseInt(lower.slice(2), 16) : parseInt(lower.slice(1), 10);
    // Surrogates and out-of-range values would throw or leave half of a pair behind.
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
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const nameFirst = new RegExp(`<meta[^>]*(?:property|name)=["']${escaped}["'][^>]*content=["']([^"']*)["']`, "i");
  const contentFirst = new RegExp(`<meta[^>]*content=["']([^"']*)["'][^>]*(?:property|name)=["']${escaped}["']`, "i");

  const match = html.match(nameFirst) || html.match(contentFirst);
  return match ? decodeHtmlEntities(match[1]) : "";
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
/** @param {string} url */
async function resolveToCdn(url) {
  let current = url;
  for (let hop = 0; hop < MAX_REDIRECTS; hop++) {
    if (!isMedalFetchUrl(current)) return null;
    const response = await fetch(current, {
      headers: { "user-agent": USER_AGENT },
      redirect: "manual",
      signal: AbortSignal.timeout(PAGE_TIMEOUT_MS),
    });
    const location = response.headers.get("location");
    if (response.status >= 300 && response.status < 400 && location) {
      await drainBody(response);
      try {
        current = new URL(location, current).href;
      } catch {
        return null;
      }
      continue;
    }
    await drainBody(response);
    break;
  }
  // Both checks, because the loop can end by running out of hops, and the last `Location` it read
  // never went through the gate at the top.
  return isCdnUrl(current) && isMedalFetchUrl(current) ? current : null;
}

/**
 * Strategy: Open Graph tags. The weakest source — it has no uploader, game or date — but it
 * survives markup changes the JSON-LD doesn't.
 */
/**
 * @param {string} html
 * @returns {Promise<PageClip | null>}
 */
async function fromMetaTags(html) {
  const raw = readMeta(html, "og:video:secure_url") || readMeta(html, "og:video:url") || readMeta(html, "og:video");
  if (!raw) return null;

  // og:video is often a medal.tv redirect endpoint rather than a direct file, and only the CDN
  // may be fetched, so follow it to the real video URL (and bail if it never lands there).
  //
  // A url already on the CDN skips the walk, but only when it's https on the default port —
  // `isCdnUrl` checks the hostname and nothing else, and this url is about to be fetched. Anything
  // else goes through `resolveToCdn`, which refuses a first hop off the Medal hosts outright.
  const url = (isCdnUrl(raw) && isMedalFetchUrl(raw)) ? raw : await resolveToCdn(raw);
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
 * @returns {Promise<PageClip | null>}
 */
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
/**
 * @param {Response} response
 * @param {string} html
 */
export function describePage(response, html) {
  const title = html.match(/<title[^>]*>([^<]*)/i)?.[1]?.trim() ?? "(no title)";
  return `HTTP ${response.status}, ${html.length} bytes, title "${title}"`;
}
