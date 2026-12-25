// @ts-check

import { USER_AGENT } from "../config.js";
import { isAllowedVideoUrl } from "../cdn/client.js";
import { fromJsonLd } from "./clip-html.js";
import { isStandInUrl } from "../../shared/medal-links.js";
import { API, fetchWithRetry, apiHeaders } from "./guest-session.js";
import { cachedVideoUrl, rememberVideoUrl, resolveVideoUrlOnce } from "./url-cache.js";
import { drainBody } from "../utils/response.js";

/** Medal's share render of a clip: a re-encode, not the file the clip plays from. */
const SHARE_RENDER = "content-social";

const PAGE_RETRY_STATUSES = new Set([429, 500, 502, 503, 504]);
const PAGE_RETRY_DELAYS_MS = [1000, 3000, 8000, 12000];
const PAGE_MAX_RETRY_WAIT_MS = 15_000;

/**
 * Wait for a shared lookup without letting one caller's cancellation cancel the shared request.
 *
 * @template T
 * @param {Promise<T>} promise
 * @param {AbortSignal | null | undefined} signal
 * @returns {Promise<T>}
 */
function withAbort(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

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
/** @param {string} clipId @param {{ signal?: AbortSignal }} [options] */
async function fromRedirect(clipId, { signal } = {}) {
  try {
    const response = await fetchWithRetry(`${API}/content/${encodeURIComponent(clipId)}/socialVideoUrl`, {
      headers: apiHeaders(),
      redirect: "manual",
      signal,
    });
    const url = response.headers.get("location") ?? "";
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
 * @param {{ preferRedirect?: boolean, useCache?: boolean, signal?: AbortSignal }} [options]
 * @returns {Promise<string>}
 */
export async function realVideoUrl(clipId, { preferRedirect = true, useCache = true, signal } = {}) {
  if (!clipId || signal?.aborted) return "";

  const ask = async () => {
    if (signal?.aborted) return "";
    const url = preferRedirect
      ? (await fromRedirect(clipId, { signal })) || (await fromClipPage(clipId, { rethrow: true, signal }))
      : await fromClipPage(clipId, { rethrow: true, signal });
    if (signal?.aborted) return "";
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

  try {
    const result = await withAbort(resolveVideoUrlOnce(clipId, async () => cachedVideoUrl(clipId) || (await ask())), signal);
    if ("error" in result || signal?.aborted) return "";
    return result.url;
  } catch {
    return "";
  }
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
  signal?.throwIfAborted();

  const result = await withAbort(resolveVideoUrlOnce(clipId, async () => {
    const cached = cachedVideoUrl(clipId);
    if (cached) return cached;

    const fresh = await fromClipPage(clipId, { rethrow: true, signal });
    rememberVideoUrl(clipId, fresh);
    return fresh;
  }), signal);
  signal?.throwIfAborted();

  if ("error" in result) throw result.error;
  return result.url;
}
