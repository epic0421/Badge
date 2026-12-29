// @ts-check

import { USER_AGENT } from "../config.js";
import { profileNameFrom } from "../../shared/medal-links.js";
import { toClip } from "./records.js";
import { fetchWithRetry, apiGet, createSession, releaseSession } from "./guest-session.js";
import { drainBody } from "../utils/response.js";
import { createLogger } from "../log.js";

const log = createLogger("medal");

const PAGE_RETRY_STATUSES = new Set([429, 500, 502, 503, 504]);
const PAGE_RETRY_DELAYS_MS = [1000, 3000, 8000];
const PAGE_MAX_RETRY_WAIT_MS = 15_000;

const PAGE_SIZE = 60;
const MAX_OFFSET = 1020;
const MAX_CLIPS_PER_PROFILE = 5000;

const SECOND_WINDOW_AFTER_PAGES = 8;

const PREFETCH_DEPTH = 4;

/**
 * The poster's numeric id from a profile page. It lives inside an escaped JSON string in the
 * page's payload, so its quotes are backslash-escaped (`\"profileId\":\"100000\"`); the
 * backslashes are optional in the pattern so it survives Medal dropping the escaping.
 */
/** @param {string} html */
function userIdFrom(html) {
  return html.match(/profileId\\*":\\*"(\d+)/)?.[1] ?? "";
}

/** The numeric id Medal has for this profile, or "" if there's no such page. */
/** @param {string} name @param {{ signal?: AbortSignal | null }} [options] */
async function resolveUserId(name, { signal } = {}) {
  const response = await fetchWithRetry(`https://medal.tv/u/${encodeURIComponent(name)}`, {
    headers: { "user-agent": USER_AGENT },
    redirect: "follow",
    medalOnly: true,
    retryStatuses: PAGE_RETRY_STATUSES,
    retryDelays: PAGE_RETRY_DELAYS_MS,
    honorRetryAfter: true,
    maxRetryWaitMs: PAGE_MAX_RETRY_WAIT_MS,
    signal,
  });
  if (response.status === 404) {
    await drainBody(response);
    return "";
  }
  if (!response.ok) {
    await drainBody(response);
    throw new Error(`profile page returned HTTP ${response.status}`);
  }

  return userIdFrom(await response.text());
}

/**
 * Why a clip walk stopped before reading the whole profile. "" means it read everything.
 *   cap       — we stopped at MAX_CLIPS_PER_PROFILE
 *   ceiling   — a single game still had more clips than one window can hold
 *   throttled — Medal kept rate limiting, even while replacing guest accounts
 *   network   — the request or its body failed before a response could be read
 *   server    — Medal returned an HTTP 5xx response
 *   invalid   — Medal returned JSON that was not a clip-page array
 *   error     — another HTTP or processing error
 */
const STOP_REASONS = {
  cap: `capped at ${MAX_CLIPS_PER_PROFILE}`,
  ceiling: "Medal hides some clips from us, so the list may be incomplete",
  throttled: "Medal rate limited us, so some clips are missing",
  network: "Medal couldn't be reached, so some clips are missing",
  server: "Medal returned a server error, so some clips are missing",
  invalid: "Medal returned an invalid response, so some clips are missing",
  error: "Medal's response couldn't be read, so some clips are missing",
};

/** @param {number} status */
function reasonForStatus(status) {
  if (status === 429) return "throttled";
  if (status >= 500) return "server";
  return "error";
}

/** @param {any} error */
function reasonForError(error) {
  const message = String(error?.message ?? "");
  const status = Number(error?.status) || Number(/HTTP (\d+)/.exec(message)?.[1]);
  if (status) return reasonForStatus(status);
  if (error instanceof TypeError || error?.name === "TimeoutError") return "network";
  return "error";
}

/** A JSON body can fail because the connection died or because Medal sent invalid JSON. */
/** @param {any} error */
function reasonForInvalidBody(error) {
  if (error instanceof TypeError || error?.name === "TimeoutError") return "network";
  return "invalid";
}

/**
 * Page through one query (a whole profile, or one game on it) up to Medal's offset ceiling.
 * `onPage` sees each page as it arrives and can return true to stop the walk early — used to
 * abandon a walk the moment it overlaps another one, since beyond that point it can only
 * re-read clips the other walk already has.
 *
 * Returns the clips it saw and why it stopped: "" (the query is fully read — a short page, or
 * `onPage` said so), "ceiling" (Medal rejected the offset, so there may be more), or a failure
 * reason such as "throttled", "network", "server", "invalid", or "error". Callers can rank them
 * against each other.
 */
/**
 * @typedef {{ filter?: string, onPage?: ((page: any[]) => boolean) | undefined, signal?: AbortSignal | null }} WalkOptions
 */

/**
 * @param {import("./guest-session.js").GuestSession} session
 * @param {string} userId
 * @param {"ASC" | "DESC"} sortDirection
 * @param {WalkOptions} [options]
 */
async function walkQuery(session, userId, sortDirection, { filter = "", onPage = () => false, signal } = {}) {
  /** @type {any[]} */
  const pages = [];
  const controller = new AbortController();
  const requestSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;

  /** @param {number} offset */
  const fetchPage = async (offset) => {
    try {
      const response = await apiGet(
        `content?userId=${userId}&privacy=0&limit=${PAGE_SIZE}&offset=${offset}&sortDirection=${sortDirection}${filter}`,
        session,
        { signal: requestSignal },
      );
      if (!response.ok) {
        await drainBody(response);
        return { response, page: null, failure: reasonForStatus(response.status) };
      }
      let page;
      try {
        page = await response.json();
      } catch (error) {
        if (requestSignal.aborted) throw error;
        return { response, page: null, failure: reasonForInvalidBody(error) };
      }
      if (!Array.isArray(page)) return { response, page: null, failure: "invalid" };
      return { response, page };
    } catch (error) {
      if (requestSignal.aborted) throw error;
      return { response: { status: 0, ok: false }, page: null, failure: reasonForError(error) };
    }
  };

  /** @type {Promise<{ response: any, page: any[] | null, failure?: string }>[]} */
  const inflight = [];
  let nextOffset = 0;

  /**
   * @template T
   * @param {Promise<T>} promise
   * @returns {Promise<T>}
   */
  const swallow = (promise) => {
    promise.catch(() => {});
    return promise;
  };

  const fillWindow = () => {
    while (inflight.length < PREFETCH_DEPTH && nextOffset <= MAX_OFFSET) {
      inflight.push(swallow(fetchPage(nextOffset)));
      nextOffset += PAGE_SIZE;
    }
  };

  try {
    fillWindow();
    for (;;) {
      if (signal?.aborted) return { pages, stopReason: "", cancelled: true };

      let next;
      try {
        next = await inflight.shift();
      } catch (error) {
        if (signal?.aborted) return { pages, stopReason: "", cancelled: true };
        throw error;
      }
      if (!next) return { pages, stopReason: "ceiling" };

      if (next.response.status === 400) return { pages, stopReason: "ceiling" };
      if (next.failure) return { pages, stopReason: next.failure };
      if (!next.response.ok || next.page === null) return { pages, stopReason: "error" };

      pages.push(next.page);
      let met;
      try {
        met = onPage(next.page);
      } catch (error) {
        if (signal?.aborted) return { pages, stopReason: "", cancelled: true };
        return { pages, stopReason: reasonForError(error) };
      }
      if (next.page.length < PAGE_SIZE || met) return { pages, stopReason: "" };

      fillWindow();
    }
  } finally {
    // A short page or a crossed walk can leave prefetch requests in flight.
    controller.abort();
    await Promise.allSettled(inflight);
  }
}

/**
 * Runs a walk to completion and recycles its guest either way.
 */
/**
 * @param {import("./guest-session.js").GuestSession} session
 * @param {string} userId
 * @param {"ASC" | "DESC"} sortDirection
 * @param {WalkOptions} options
 */
async function walkAndRelease(session, userId, sortDirection, options) {
  try {
    const result = await walkQuery(session, userId, sortDirection, options);
    if (result.stopReason === "throttled") session.token = "";
    return result;
  } finally {
    releaseSession(session);
  }
}
/** The games a profile has clips in, from its follow list plus whatever the feed showed. */
/**
 * @param {any[][]} pages
 * @param {any[]} followed
 */
function categoriesFrom(pages, followed) {
  const ids = new Set(followed);
  for (const page of pages) {
    for (const item of page) if (item.category?.categoryId) ids.add(item.category.categoryId);
  }
  return [...ids];
}

/** @type {Record<string, number>} */
const REASON_SEVERITY = { "": 0, ceiling: 1, throttled: 2, network: 2, server: 2, invalid: 2, error: 2 };
/** @param {string} a @param {string} b */
const worse = (a, b) => (REASON_SEVERITY[a] >= REASON_SEVERITY[b] ? a : b);

/**
 * Every public clip on a profile, as { clips, stopReason }.
 *
 * Medal refuses any offset of 1020 or more, so a single walk can never read past ~1020 clips.
 * But the ceiling applies per query, and the API honours both `sortDirection` and
 * `categoryId` — so there's more than one way to slice a profile into windows.
 *
 * The cheap slice is the obvious one: read the profile newest-first, and — if it turns out to
 * be too big for one window — oldest-first as well. Two independent 1020-clip windows cover
 * the profile as long as they meet, and they provably do: each walk stops the instant it reads
 * a clip the other has already read, so a meeting is witnessed rather than assumed. That
 * covers profiles up to ~2040 clips.
 *
 * The second walk is only started once the first has proved the profile is big, because it
 * needs a guest session of its own and signing one up is rate limited. Small profiles — almost
 * all of them — never pay for it.
 *
 * Only when the two ends don't meet (a profile bigger than ~2040 clips) do we fall back to the
 * expensive slice: `categoryId` is a filter too, so walking the profile game by game gives each
 * game its own fresh 1020-clip window and multiplies the reachable total. The follow list at
 * `users/<id>/categories` seeds that game list, but it misses games the user posted once
 * without following, so the games seen in the feed are unioned in.
 *
 * If Medal throttles us harder than guest rotation can absorb, we keep what we have rather than
 * failing the whole profile.
 */
/**
 * @param {string} userId
 * @param {{ signal?: AbortSignal | null, onProgress?: ((clips: any[]) => void) | null }} [options]
 */
async function fetchClips(userId, { signal, onProgress } = {}) {
  const seen = new Set();
  const descIds = new Set();
  const ascIds = new Set();
  /** @type {any[]} */
  const clips = [];

  /** @param {any[]} page */
  const count = (page) => {
    /** @type {any[]} */
    const added = [];
    for (const item of page) {
      if (seen.has(item.contentId)) continue;
      seen.add(item.contentId);
      const clip = toClip(item);
      clips.push(clip);
      added.push(clip);
    }
    if (added.length && onProgress) onProgress(added);
  };

  /**
   * @param {Set<unknown>} own
   * @param {Set<unknown>} other
   * @param {any[]} page
   */
  const crossed = (own, other, page) => {
    const met = page.some((item) => other.has(item.contentId));
    for (const item of page) own.add(item.contentId);
    count(page);
    return met;
  };

  let covered = false;
  /** @type {Promise<any> | null} */
  let oldestWalk = null;
  let fullPages = 0;

  const newest = await walkAndRelease(createSession(), userId, "DESC", {
    signal,
    onPage: (page) => {
      if (page.length === PAGE_SIZE && ++fullPages === SECOND_WINDOW_AFTER_PAGES) {
        oldestWalk = walkAndRelease(createSession(), userId, "ASC", {
          signal,
          onPage: (older) => covered || crossed(ascIds, descIds, older),
        }).catch((error) => ({ pages: [], stopReason: reasonForError(error) }));
      }

      const met = crossed(descIds, ascIds, page);
      if (met || page.length < PAGE_SIZE) covered = true;
      return covered;
    },
  });
  if (newest.cancelled || signal?.aborted) {
    return { clips: sortNewest(clips), stopReason: "", cancelled: true };
  }
  if (!newest.pages.length) {
    if (newest.stopReason === "") throw new Error("clip lookup failed");
    return { clips: sortNewest(clips), stopReason: newest.stopReason };
  }

  const oldest = oldestWalk ? await oldestWalk : { pages: [], stopReason: "ceiling" };
  if (newest.stopReason === "" || oldest.stopReason === "") {
    return { clips: sortNewest(clips), stopReason: "" };
  }

  let stopReason = worse(newest.stopReason, oldest.stopReason);
  const followed = await followedCategories(userId, { signal });
  const categories = categoriesFrom([...newest.pages, ...oldest.pages], followed);
  const session = createSession();

  try {
    for (const categoryId of categories) {
      if (signal?.aborted) {
        return { clips: sortNewest(clips), stopReason, cancelled: true };
      }
      const { pages, stopReason: why } = await walkQuery(session, userId, "DESC", {
        filter: `&categoryId=${encodeURIComponent(categoryId)}`,
        signal,
      });
      for (const page of pages) count(page);
      stopReason = worse(stopReason, why);

      if (clips.length >= MAX_CLIPS_PER_PROFILE) {
        return { clips: sortNewest(clips).slice(0, MAX_CLIPS_PER_PROFILE), stopReason: "cap" };
      }
      if (stopReason === "throttled") break;
    }
  } finally {
    releaseSession(session);
  }

  return { clips: sortNewest(clips), stopReason };
}

/** Newest first, so the queue reads the way Medal's own grid does. */
/** @param {any[]} clips */
function sortNewest(clips) {
  return clips.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
}

/**
 * The games a profile follows. This is a shortcut for finding them, not the authority: it
 * misses games the user posted in once without following, which is why the feed's own
 * categories are unioned in as well. Best-effort — an empty list only costs us a walk.
 */
/** @param {string} userId @param {{ signal?: AbortSignal | null }} [options] */
async function followedCategories(userId, { signal } = {}) {
  const session = createSession();
  try {
    const response = await apiGet(`users/${userId}/categories`, session, { signal });
    if (!response.ok) {
      await drainBody(response);
      return [];
    }
    const list = await response.json();
    return Array.isArray(list) ? list.map((category) => category?.categoryId).filter(Boolean) : [];
  } catch {
    return [];
  } finally {
    releaseSession(session);
  }
}

/**
 * Every public clip on a profile page, as { username, clips, note, error }. Never throws.
 *
 * The clips come back without their video urls: most of a profile's clips are disguised, and
 * chasing all of them costs minutes of clip pages for clips the user may never touch. The fetch
 * job resolves the urls it needs afterwards, so a profile read is quick and the links fill in
 * underneath it. See ../jobs/add-jobs.js.
 *
 * `note` is a ready-made explanation when we couldn't read the whole profile, else "".
 */
/**
 * @param {string} link
 * @param {{ signal?: AbortSignal | null, onProgress?: ((clips: any[]) => void) | null }} [options]
 */
export async function scrapeProfile(link, options = {}) {
  const empty = { username: "", clips: [], note: "", error: "" };
  const name = profileNameFrom(link);
  if (!name) return { ...empty, error: "That isn't a profile link." };

  /** Clips handed to the job before a later failure; a thrown error must not discard them. */
  /** @type {any[]} */
  const discovered = [];
  /** @param {string} reason */
  const failureMessage = (reason) =>
    STOP_REASONS[/** @type {keyof typeof STOP_REASONS} */ (reason)] ?? "Couldn't reach Medal — please try again.";

  try {
    const userId = await resolveUserId(name, { signal: options.signal });
    if (!userId) return { ...empty, error: "Couldn't find that profile." };

    const { clips, stopReason } = await fetchClips(userId, {
      ...options,
      onProgress: (fresh) => {
        discovered.push(...fresh);
        options.onProgress?.(fresh);
      },
    });

    if (!clips.length) {
      if (stopReason) return { ...empty, username: name, error: failureMessage(stopReason) };
      return { ...empty, username: name, note: "no public clips", error: "" };
    }

    return { username: clips[0].username, clips, note: STOP_REASONS[/** @type {keyof typeof STOP_REASONS} */ (stopReason)] ?? "", error: "" };
  } catch (/** @type {any} */ error) {
    log.error("could not read profile", { link, error: error.message });
    const reason = reasonForError(error);
    if (discovered.length) {
      const clips = sortNewest(discovered);
      return { username: clips[0].username, clips, note: STOP_REASONS[reason] ?? "", error: "" };
    }
    return { ...empty, username: name, error: failureMessage(reason) };
  }
}
