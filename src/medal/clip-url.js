// @ts-check
// Getting the real file for a clip Medal is pretending is private.
//
// The content API doesn't withhold the clips it wants to look private — it swaps the file,
// pointing `contentUrl` at a stand-in of Medal's own branding (see `isStandInUrl` in
// ../shared/medal-links.js) and flagging the record `requireLogin`. That's what makes Medal's
// profile grid say "Log in to watch". The clips themselves are public, which is why opening one
// by its link works: the clip page embeds the real signed url in its JSON-LD, and the API will
// hand the same url to anyone at
//
//     GET /api/content/<id>/socialVideoUrl   ->  307, location: <signed cdn.medal.tv url>
//
// which is the endpoint Medal's own `og:video` tag points logged-out visitors at. It needs no
// auth token, so unlike the rest of the API it costs nothing against a guest's request budget.
//
// Two sources are used, because they don't always agree:
//
//   1. the redirect — one small request;
//   2. the clip page — bigger (~285 KB gzipped), but authoritative.
//
// The disagreement that makes (2) necessary: `socialVideoUrl` sometimes points at
// `ugcc/content-social/…`, a separate re-encode Medal renders for sharing. It's a different
// file from the clip — measured on one: same 1920x1080@60 and frame count, but 16.3 Mbps
// against the original's 8.3, and 0.3s longer. The player uses the original, so a redirect to
// the share render is treated as no answer and the page is asked instead.
//
// Which one gets asked depends on how many clips are being resolved. For a single clip the
// redirect is tried first and is usually enough. For a batch it isn't: on profiles that disguise
// their clips at all, nearly every disguised clip comes back `content-social`, so the redirect is
// a wasted request every time (measured: usable for 2 of 197 disguised clips, 0 of 15 on
// another). See `realVideoUrl`'s `preferRedirect`.
//
// What comes back is a signed url, so nothing downstream treats these differently. It is not
// signed for the same length of time as the `contentUrl` in a content list, though: each url
// carries its own deadline nested in `auth=exp=`, and a url obtained this way lasts about six
// hours where a content list's `contentUrl` lasts about one. `./url-cache.js` reads the deadline
// from the url rather than assuming either figure.

import { USER_AGENT } from "../config.js";
import { isAllowedVideoUrl } from "../cdn/client.js";
import { fromJsonLd } from "./clip-html.js";
import { isStandInUrl } from "../../shared/medal-links.js";
import { API, fetchWithRetry, apiHeaders } from "./guest-session.js";
import { cachedVideoUrl, rememberVideoUrl, resolveVideoUrlOnce } from "./url-cache.js";
import { drainBody } from "../utils/response.js";

/** Medal's share render of a clip: a re-encode, not the file the clip plays from. */
const SHARE_RENDER = "content-social";

// Medal rate-limits the clip page and answers 429 with `retry-after: 10`. A page fetch that gives
// up on the first 429 is indistinguishable from a clip that really is unreadable, so every
// throttled clip silently disappears from the results.
const PAGE_RETRY_STATUSES = new Set([429, 500, 502, 503, 504]);
// These are only a floor for responses that omit `retry-after`. Retrying early just burns another
// request against the same window: a probe that retried on 0.3/1/2.5/6s recovered 19 of 67
// throttled clips, while one that waited out the advertised 10s recovered 255 of 256.
const PAGE_RETRY_DELAYS_MS = [1000, 3000, 8000, 12000];
// Has to clear the 10s Medal advertises, or the cap would truncate the header back to 8s.
const PAGE_MAX_RETRY_WAIT_MS = 15_000;

/**
 * A url worth handing to the downloader: on the CDN the fetcher accepts, and neither Medal's
 * stand-in nor its share render. This is the only gate a `location` header passes on its way to
 * being downloaded, so it's what stops a redirect from making the server an open proxy.
 */
/** @param {string} url */
export function isUsableVideoUrl(url) {
  if (!isAllowedVideoUrl(url) || isStandInUrl(url)) return false;
  return !url.includes(SHARE_RENDER);
}

/** The redirect's target if it's a real clip file, else "". */
/** @param {string} clipId */
async function fromRedirect(clipId) {
  try {
    const response = await fetchWithRetry(`${API}/content/${encodeURIComponent(clipId)}/socialVideoUrl`, {
      headers: apiHeaders(),
      redirect: "manual",
    });
    const url = response.headers.get("location") ?? "";
    // A redirect we decline to follow still owns a socket; release it either way.
    await drainBody(response);
    return isUsableVideoUrl(url) ? url : "";
  } catch {
    return "";
  }
}

/**
 * The url the clip page's JSON-LD names, if it's a real clip file, else "".
 *
 * `rethrow` lets a caller tell the two ways a page fails to answer: a page that came back and named
 * nothing (or refused outright) is Medal saying no, while a fetch that never completed says nothing
 * at all. Swallowing both is right for a one-off lookup — one clip missing beats a failed request —
 * and wrong for a walk that has to record a verdict per clip. See `clipPageUrl`.
 */
/**
 * @param {string} clipId
 * @param {{ rethrow?: boolean, signal?: AbortSignal }} [options]
 */
async function fromClipPage(clipId, { rethrow = false, signal } = {}) {
  try {
    const response = await fetchWithRetry(`https://medal.tv/clips/${encodeURIComponent(clipId)}`, {
      headers: { "user-agent": USER_AGENT },
      redirect: "follow",
      retryStatuses: PAGE_RETRY_STATUSES,
      retryDelays: PAGE_RETRY_DELAYS_MS,
      honorRetryAfter: true,
      maxRetryWaitMs: PAGE_MAX_RETRY_WAIT_MS,
      // Without this the retry loop's own abort guards and its `sleep` between attempts are all inert,
      // and a throttled page (429 + `retry-after`) keeps a cancelled job — and the shutdown that is
      // waiting on it — busy for minutes.
      signal,
    });
    if (!response.ok) {
      await drainBody(response);
      return "";
    }

    const clip = (await fromJsonLd(await response.text()))?.url ?? "";
    return isUsableVideoUrl(clip) ? clip : "";
  } catch (error) {
    if (rethrow) throw error;
    return "";
  }
}

/**
 * The real video url for one clip, or "" if Medal won't give it. Best-effort by design: a clip
 * we can't resolve is one clip missing, never a whole fetch failed.
 *
 * `preferRedirect` tries the cheap redirect first. Worth it for a single clip, where one extra
 * request is nothing — but not for a batch, where it's ~932 requests that answer usefully about
 * 1% of the time (measured: 2 of 197 disguised clips, 0 of 15 on another profile).
 *
 * A url Medal has already handed over is reused while its own signature still holds, and a clip
 * being resolved right now by someone else is waited on rather than bought again (see
 * ./url-cache.js). `useCache: false` skips both and pays for the page again — the caller retrying a
 * failed download wants a *different* url, and handing it back the one that just failed, or the
 * one someone else is mid-way through fetching, is useless.
 *
 * Joining someone else's run is why the page is asked with `rethrow: true` here too, and the error
 * is swallowed at *this* level instead: the shared answer has to say whether the page failed or
 * Medal refused, because the other caller (`clipPageUrl`) tells those apart.
 */
/**
 * @param {string} clipId
 * @param {{ preferRedirect?: boolean, useCache?: boolean }} [options]
 * @returns {Promise<string>}
 */
export async function realVideoUrl(clipId, { preferRedirect = true, useCache = true } = {}) {
  if (!clipId) return "";

  // The fresh-url path still asks the redirect first: `useCache: false` says "don't hand me what
  // you already have", not "don't use the cheap endpoint".
  const ask = async () => {
    const url = preferRedirect
      ? (await fromRedirect(clipId)) || (await fromClipPage(clipId, { rethrow: true }))
      : await fromClipPage(clipId, { rethrow: true });
    rememberVideoUrl(clipId, url);
    return url;
  };

  if (!useCache) {
    try {
      return await ask();
    } catch {
      return "";
    }
  }

  const result = await resolveVideoUrlOnce(clipId, async () => cachedVideoUrl(clipId) || (await ask()));
  // Best-effort: a page nobody answered is one clip missing.
  if ("error" in result) return "";
  return result.url;
}

/**
 * One clip page, with the two failures kept apart: `""` means Medal answered and wouldn't give the
 * clip, and a thrown error means nobody answered.
 *
 * `realVideoUrl` folds both into `""`, which is the right call for a single lookup but not for the
 * fetch job (see ../jobs/add-jobs.js): a clip Medal refused is finished, while a clip whose fetch
 * threw is still worth chasing. Marking the second group as a refusal would leave the tail of a
 * thousand-clip list permanently marked unavailable after a server restart.
 *
 * Like `realVideoUrl`, a page already being fetched for this clip is joined rather than bought
 * again, and the joined answer carries *why* it failed rather than a rejection, so a "Medal
 * refused" is never turned into a "nobody answered" by whichever caller started the request.
 */
/**
 * @param {string} clipId
 * @param {{ signal?: AbortSignal }} [options]
 * @returns {Promise<string>}
 */
export async function clipPageUrl(clipId, { signal } = {}) {
  if (!clipId) return "";

  const result = await resolveVideoUrlOnce(clipId, async () => {
    const cached = cachedVideoUrl(clipId);
    if (cached) return cached;

    const fresh = await fromClipPage(clipId, { rethrow: true, signal });
    rememberVideoUrl(clipId, fresh);
    return fresh;
  });

  // A run that never answered rethrows: the walk has to be able to tell that from Medal's "no".
  if ("error" in result) throw result.error;
  return result.url;
}
