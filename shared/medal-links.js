// @ts-check
// Everything the server and the browser both need to know about Medal's link shapes.
//
// Plain ESM with no runtime imports, so the same module is loaded by Node and by the page. Keeping
// the parsing in one place matters because the two ends have to agree: the browser decides which
// links are profiles, and the server re-parses the link it is handed to find the profile name. Any
// drift between them shows up as a profile being fetched as a clip.

const MEDAL_PAGE_HOST = "medal.tv";
export const MEDAL_CDN_HOST = "cdn.medal.tv";

/** A link to a Medal page. Anything else (a CDN url, a pasted fragment) isn't one. */
const PAGE_LINK = /^https:\/\/medal\.tv\/./;

/**
 * The same host, however it was pasted: the scheme may be missing and the host may be any case.
 *
 * `PAGE_LINK` is the stricter form, and it stays strict — it gates links that go on the wire and into
 * an `href`. This one answers a different question, "did the user mean this to be a Medal link?", which
 * is a question about a paste rather than about a url we're about to fetch.
 *
 * The host is anchored and `www.` is the only subdomain accepted, so a host that merely *ends* in
 * medal.tv (notmedal.tv, sub.medal.tv) isn't mistaken for one, and neither is Medal's own CDN host.
 */
const PASTED_PAGE_LINK = /^(?:https?:\/\/)?(?:www\.)?medal\.tv\/./i;

/**
 * A profile link ("…/u/<name>", with or without a Medal locale prefix like /en/ or /zh-Hans/)
 * points at a whole page of clips rather than one clip, so it's handled separately from
 * clip links. The name is captured; anything after it is ignored.
 */
const PROFILE_LINK = /^https:\/\/medal\.tv\/(?:[a-z]{2,3}(?:-[A-Za-z]{2,4})?\/)?u\/([^/?#]+)/;

/** The clip id inside a path, wherever "clips" appears: /clips/abc, /games/x/clips/abc/embed. */
const CLIP_ID = /(?:^|\/)clips\/([^/?#]+)/;

/**
 * Every place a Medal link starts inside pasted text, so we can break run-together links onto
 * their own lines. The scheme is optional (people paste "medal.tv/…" bare), but the bare form
 * carries a lookbehind: without it a *different* host that merely ends in "medal.tv"
 * (notmedal.tv, sub.medal.tv) would be split too, turning "https://notmedal.tv/clips/x" into a
 * bogus "https://medal.tv/clips/x" clip plus a junk "https://not" fragment. A scheme always
 * marks a host boundary, so only the bare form needs the guard.
 *
 * The host is matched in any case, like `PASTED_PAGE_LINK`: this rewrite is the only thing that gives a
 * pasted link the scheme `parseLinks` then insists on, so a case-sensitive match meant a paste of
 * "HTTPS://MEDAL.TV/clips/x" was dropped in silence while the server — which is case-insensitive too —
 * would have fetched it. The replacement is always the canonical lower-case host, so nothing downstream
 * sees the spelling that arrived.
 */
const MEDAL_LINK_START = /(?:https?:\/\/(?:www\.)?|(?<![A-Za-z0-9.-])(?:www\.)?)medal\.tv\//gi;

/** Characters that must never appear in a url we put in an href or hand to fetch(). */
const UNSAFE_IN_URL = /[^\x21-\x7E]/;

/** @param {unknown} link */
export function isMedalLink(link) {
  return typeof link === "string" && PAGE_LINK.test(link);
}

/**
 * Whether a pasted line was *meant* to be a Medal link, however it was spelled: the scheme may be
 * missing and the host may be any case.
 *
 * `isMedalLink` is the stricter form and stays strict, because it gates links that go on the wire and
 * into an `href`. This answers the other question — "is there any point asking about this?" — which is
 * asked about a paste before anything is fetched. A line that fails it is a typo or someone else's
 * site, and the answer the user wants is to be told, not to watch a job fail one clip per line.
 */
/** @param {unknown} link @returns {boolean} */
export function looksLikeMedalLink(link) {
  return typeof link === "string" && PASTED_PAGE_LINK.test(link);
}

/**
 * The canonical spelling of a pasted Medal link: `https://` and a lower-case host.
 *
 * `looksLikeMedalLink` deliberately accepts a bare host and any case, because it answers "is there any
 * point asking about this?" about a paste. Everything downstream — `isMedalLink`, `PROFILE_LINK`,
 * `canonicalClipUrl` — is strict, because those gate what goes on the wire. Admitting a link on the
 * lenient test and routing it with the strict ones meant `medal.tv/u/someone` was queued as a *clip*
 * and `https://MEDAL.TV/clips/abc` was refused by the fetcher, so a perfectly good paste failed one
 * line at a time. Canonicalising once, before routing, makes every admitted spelling satisfy all of
 * them.
 */
/** @param {string} link @returns {string} */
export function canonicalizeMedalLink(link) {
  if (isMedalLink(link)) return link;
  const rest = link.replace(/^(?:https?:\/\/)?(?:www\.)?medal\.tv\//i, "");
  return rest ? `https://medal.tv/${rest}` : link;
}

/**
 * Break pasted text at every Medal link, so links pasted with no separator between them
 * ("…/clips/1https://medal.tv/clips/2") end up on their own lines. Non-Medal text is left
 * untouched; the caller splits on newlines and classifies each piece.
 */
/** @param {unknown} text @returns {string} */
export function separateMedalLinks(text) {
  return String(text).replace(MEDAL_LINK_START, "\nhttps://medal.tv/");
}

/** The clip id from any Medal link, or "" if the link doesn't carry one. */
/** @param {unknown} link @returns {string} */
export function clipIdFrom(link) {
  return CLIP_ID.exec(String(link))?.[1] ?? "";
}

/**
 * The part of a link that identifies the clip. A clip is uniquely known by the id after
 * "clips", so we key on that alone — this treats "…/clips/abc", "…/clips/abc/embed",
 * "…/games/minecraft/clips/abc" and any "?query"/"#fragment" as the same clip. Links
 * without a clip id fall back to their path so they still dedup against themselves.
 */
/** @param {unknown} link @returns {string} */
export function clipKey(link) {
  const clipId = clipIdFrom(link);
  if (clipId) return `clip:${clipId}`;
  return toPath(link);
}

/**
 * Drop tracking noise (a query string like ?utm_source=… and #fragments) from a link. The path is
 * kept exactly as-is, since the clip is identified by its path and the rest is share cruft.
 */
/** @param {unknown} link @returns {string} */
export function stripTracking(link) {
  return String(link).replace(/[?#].*$/, "");
}

/** The link's path on medal.tv, without host, query or fragment. */
/** @param {unknown} link @returns {string} */
function toPath(link) {
  return stripTracking(link).replace(/^https?:\/\/medal\.tv\//i, "");
}

/**
 * The profile name from a "…/u/<name>" link, or "" if this isn't one. Locale prefixes are
 * accepted so we can always re-request the canonical page. Percent-escapes are decoded,
 * falling back to the raw text if they aren't valid UTF-8.
 */
/** @param {unknown} link @returns {string} */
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
 * The canonical clip page for a pasted link: everything up to and including the clip id, so
 * "…/clips/abc/whatever?x=1" becomes "https://medal.tv/…/clips/abc". Links with no clip id keep
 * their path (minus tracking noise).
 */
/** @param {unknown} link @returns {string} */
export function canonicalClipUrl(link) {
  const segments = toPath(link).split("/");
  const clipsIndex = segments.indexOf("clips");

  if (clipsIndex !== -1 && segments[clipsIndex + 1]) {
    return `https://medal.tv/${segments.slice(0, clipsIndex + 2).join("/")}`;
  }
  return `https://medal.tv/${segments.join("/")}`;
}

/**
 * A link safe to put in an href. `link` comes from whatever was pasted (or from Medal's API),
 * and an href is a classic injection point, so anything that isn't a plain https medal.tv
 * url — or that carries whitespace, control characters or quotes — gets no link at all.
 */
/** @param {unknown} link @returns {string} */
export function medalPageUrl(link) {
  if (typeof link !== "string" || !PAGE_LINK.test(link)) return "";
  if (UNSAFE_IN_URL.test(link)) return "";
  try {
    const url = new URL(link);
    return url.protocol === "https:" && url.hostname === MEDAL_PAGE_HOST ? link : "";
  } catch {
    return "";
  }
}

/** True for a url on Medal's video CDN. Used by the browser to sanity-check what it's shown. */
/** @param {unknown} raw @returns {boolean} */
export function isCdnUrl(raw) {
  try {
    return new URL(String(raw)).hostname === MEDAL_CDN_HOST;
  } catch {
    return false;
  }
}

/**
 * True for an https url on one of the two Medal hosts this server is willing to *fetch* from:
 * `medal.tv` (its pages and redirect endpoints) or `cdn.medal.tv` (the video files).
 *
 * Stricter than `isCdnUrl`, and deliberately so. `isCdnUrl` answers a question the browser asks about
 * a url it has already been shown; this one gates an outbound request the server makes on behalf of a
 * url it read out of page markup, where the stakes are a request to somebody else's host. So the
 * scheme is checked (plain http is spoofable on the way to the real host) and the port is too, for
 * the same reason `isAllowedVideoUrl` in src/cdn/client.js checks it: `cdn.medal.tv:4443` is a
 * different service wearing a familiar name.
 */
/** @param {unknown} raw @returns {boolean} */
export function isMedalFetchUrl(raw) {
  try {
    const url = new URL(String(raw));
    return url.protocol === "https:" && url.port === "" && (url.hostname === MEDAL_PAGE_HOST || url.hostname === MEDAL_CDN_HOST);
  } catch {
    return false;
  }
}

/**
 * True for Medal's stand-in file rather than a real clip.
 *
 * When the content API decides a clip should look private — the ones that make Medal's own
 * profile grid say "Log in to watch" — it doesn't withhold the clip, it swaps the file:
 * `contentUrl` comes back pointing at a clip of Medal's own branding, named
 * `privacy-protected-guest-*.mp4`. Downloading it gets you Medal's promo reel, not the clip,
 * so it's never a usable answer. Matched on the marker in the name rather than the whole path
 * so it survives Medal renaming the file.
 */
/** @param {unknown} url @returns {boolean} */
export function isStandInUrl(url) {
  return typeof url === "string" && url.includes("privacy-protected");
}
