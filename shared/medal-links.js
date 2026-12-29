// @ts-check

const MEDAL_PAGE_HOST = "medal.tv";
export const MEDAL_CDN_HOST = "cdn.medal.tv";

/** Strict Medal page URL matcher. */
const PAGE_LINK = /^https:\/\/medal\.tv\/./;

/** Lenient pasted Medal link matcher. */
const PASTED_PAGE_LINK = /^(?:https?:\/\/)?(?:www\.)?medal\.tv\/./i;

/** Profile link matcher. */
const PROFILE_LINK = /^https:\/\/medal\.tv\/(?:[a-z]{2,3}(?:-[A-Za-z]{2,4})?\/)?u\/([^/?#]+)/;

/** Clip ID matcher. */
const CLIP_ID = /(?:^|\/)clips\/([^/?#]+)/;

/** Find Medal link starts in pasted text. */
const MEDAL_LINK_START = /(?:https?:\/\/(?:www\.)?|(?<![A-Za-z0-9.-])(?:www\.)?)medal\.tv\//gi;

/** Characters unsafe in URLs. */
const UNSAFE_IN_URL = /[^\x21-\x7E]/;

/**
 * Whether a link is a strict Medal page URL.
 *
 * @param {unknown} link
 * @returns {boolean}
 */
export function isMedalLink(link) {
  return typeof link === "string" && PAGE_LINK.test(link);
}

/**
 * Whether a pasted line was meant to be a Medal link.
 *
 * @param {unknown} link
 * @returns {boolean}
 */
export function looksLikeMedalLink(link) {
  return typeof link === "string" && PASTED_PAGE_LINK.test(link);
}

/**
 * Canonicalize a pasted Medal link to HTTPS and a lowercase host.
 *
 * @param {string} link
 * @returns {string}
 */
export function canonicalizeMedalLink(link) {
  if (isMedalLink(link)) return link;
  const rest = link.replace(/^(?:https?:\/\/)?(?:www\.)?medal\.tv\//i, "");
  return rest ? `https://medal.tv/${rest}` : link;
}

/**
 * Split pasted text at Medal link boundaries.
 *
 * @param {unknown} text
 * @returns {string}
 */
export function separateMedalLinks(text) {
  return String(text).replace(MEDAL_LINK_START, "\nhttps://medal.tv/");
}

/**
 * Extract a clip ID, or return an empty string.
 *
 * @param {unknown} link
 * @returns {string}
 */
export function clipIdFrom(link) {
  return CLIP_ID.exec(String(link))?.[1] ?? "";
}

/**
 * Return the stable identity key for a clip link.
 *
 * @param {unknown} link
 * @returns {string}
 */
export function clipKey(link) {
  const clipId = clipIdFrom(link);
  if (clipId) return `clip:${clipId}`;
  return toPath(link);
}

/**
 * Remove query strings and fragments from a link.
 *
 * @param {unknown} link
 * @returns {string}
 */
export function stripTracking(link) {
  return String(link).replace(/[?#].*$/, "");
}

/**
 * Return a link's path without host, query, or fragment.
 *
 * @param {unknown} link
 * @returns {string}
 */
function toPath(link) {
  return stripTracking(link).replace(/^https?:\/\/medal\.tv\//i, "");
}

/**
 * Extract a profile name, decoding valid percent escapes.
 *
 * @param {unknown} link
 * @returns {string}
 */
export function profileNameFrom(link) {
  const match = PROFILE_LINK.exec(String(link));
  if (!match) return "";
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}

/**
 * Return the canonical clip page URL.
 *
 * @param {unknown} link
 * @returns {string}
 */
export function canonicalClipUrl(link) {
  const segments = toPath(link).split("/");
  const clipsIndex = segments.indexOf("clips");

  if (clipsIndex !== -1 && segments[clipsIndex + 1]) {
    return `https://medal.tv/${segments.slice(0, clipsIndex + 2).join("/")}`;
  }
  return `https://medal.tv/${segments.join("/")}`;
}

/**
 * Return a safe Medal page URL for an href, or an empty string.
 *
 * @param {unknown} link
 * @returns {string}
 */
export function medalPageUrl(link) {
  if (typeof link !== "string" || !PAGE_LINK.test(link)) return "";
  if (UNSAFE_IN_URL.test(link)) return "";
  try {
    const url = new URL(link);
    return url.protocol === "https:" &&
      url.hostname === MEDAL_PAGE_HOST &&
      url.port === "" &&
      !url.username &&
      !url.password
      ? link
      : "";
  } catch {
    return "";
  }
}

/**
 * Whether a URL is on Medal's video CDN.
 *
 * @param {unknown} raw
 * @returns {boolean}
 */
export function isCdnUrl(raw) {
  try {
    return new URL(String(raw)).hostname === MEDAL_CDN_HOST;
  } catch {
    return false;
  }
}

/**
 * Whether a URL is an allowed HTTPS Medal fetch target.
 *
 * @param {unknown} raw
 * @returns {boolean}
 */
export function isMedalFetchUrl(raw) {
  try {
    const url = new URL(String(raw));
    return url.protocol === "https:" &&
      url.port === "" &&
      !url.username &&
      !url.password &&
      (url.hostname === MEDAL_PAGE_HOST || url.hostname === MEDAL_CDN_HOST);
  } catch {
    return false;
  }
}

/**
 * Whether a URL is Medal's privacy stand-in rather than a real clip.
 *
 * @param {unknown} url
 * @returns {boolean}
 */
/** Normalize a URL for matching without trusting its original casing or encoding. */
/** @param {unknown} value */
function normalizedUrlText(value) {
  if (typeof value !== "string") return "";
  try {
    return decodeURIComponent(new URL(value).href).toLowerCase();
  } catch {
    return value.toLowerCase();
  }
}

/** @param {unknown} url @returns {boolean} */
export function isStandInUrl(url) {
  return normalizedUrlText(url).includes("privacy-protected");
}

/**
 * Whether a URL is a real, directly downloadable Medal video file.
 *
 * This is deliberately stricter than the CDN socket allow-list: stand-in and share-render URLs
 * are on the right host but are not the clip the user asked to save.
 *
 * @param {unknown} raw
 * @returns {boolean}
 */
export function isUsableVideoUrl(raw) {
  if (typeof raw !== "string") return false;
  try {
    const url = new URL(raw);
    return (
      url.protocol === "https:" &&
      url.port === "" &&
      url.hostname === MEDAL_CDN_HOST &&
      !url.username &&
      !url.password &&
      !isStandInUrl(raw) &&
      !normalizedUrlText(raw).includes("content-social")
    );
  } catch {
    return false;
  }
}
