// @ts-check
// Reads the clip list from a medal.tv profile page (https://medal.tv/u/<name>).
//
// The API side of this — guest tokens, throttling, retries — lives in ./guest-session.js.
// What's here is the interesting part: how to read a profile that Medal refuses to give you
// all at once.
//
// That API only filters by the poster's *numeric* id — a userName passed to it is silently
// ignored and you get unrelated clips back — so we first scrape the id out of the profile
// page's server-rendered payload.

import { USER_AGENT } from "../config.js";
import { profileNameFrom } from "../../shared/medal-links.js";
import { toClip } from "./records.js";
import { fetchWithRetry, apiGet, createSession, releaseSession } from "./guest-session.js";
import { drainBody } from "../utils/response.js";
import { createLogger } from "../log.js";

const log = createLogger("medal");

// The profile *page* (as opposed to the API) has no guest token to trade in when Medal rate
// limits it, so waiting it out is the only move. Longer waits than the API's, because a page
// limit is usually a window that needs to expire rather than a transient blip.
const PAGE_RETRY_STATUSES = new Set([429, 500, 502, 503, 504]);
const PAGE_RETRY_DELAYS_MS = [1000, 3000, 8000];
// Medal answers a page 429 with `retry-after: 10`, and these delays are only a floor for a response
// that omits the header. Waiting less than the window it advertises just spends another request on
// the same closed window — see the measured note in ./clip-url.js, where the same clip page went from
// recovering 19 of 67 throttled clips to 255 of 256 once the header was honoured. The cap has to
// clear the advertised 10s or it would truncate the header back down to the delays.
const PAGE_MAX_RETRY_WAIT_MS = 15_000;

const PAGE_SIZE = 60; // the largest page the API accepts; bigger pages mean fewer requests
const MAX_OFFSET = 1020; // Medal rejects any offset at or beyond this
const MAX_CLIPS_PER_PROFILE = 5000; // so one huge profile can't pin the server

// How far the newest-first walk has to get, in full pages, before we start a second walk from
// the other end. A second walk needs its own guest session and sign-ups are the rate limited
// part of this, so it's only worth starting once the profile has shown it's big enough that
// one window probably won't hold it.
const SECOND_WINDOW_AFTER_PAGES = 8;

// How many pages of one walk to have in flight at a time. Medal serves several concurrent
// requests from a single guest without throttling, and each page is almost entirely
// round-trip latency, so reading a few at once is close to free.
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
/** @param {string} name */
async function resolveUserId(name) {
  // 429 is in the retry set on purpose: this one request gates the entire profile, and Medal
  // rate limits the page endpoint readily. Its default set covers only 5xx, so a single
  // rate-limit would abort the whole fetch and report it as "Couldn't reach Medal".
  const response = await fetchWithRetry(`https://medal.tv/u/${encodeURIComponent(name)}`, {
    headers: { "user-agent": USER_AGENT },
    redirect: "follow",
    retryStatuses: PAGE_RETRY_STATUSES,
    retryDelays: PAGE_RETRY_DELAYS_MS,
    honorRetryAfter: true,
    maxRetryWaitMs: PAGE_MAX_RETRY_WAIT_MS,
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
 */
const STOP_REASONS = {
  cap: `capped at ${MAX_CLIPS_PER_PROFILE}`,
  ceiling: "Medal hides some clips from us, so the list may be incomplete",
  throttled: "Medal rate limited us, so some clips are missing",
};

/**
 * Page through one query (a whole profile, or one game on it) up to Medal's offset ceiling.
 * `onPage` sees each page as it arrives and can return true to stop the walk early — used to
 * abandon a walk the moment it overlaps another one, since beyond that point it can only
 * re-read clips the other walk already has.
 *
 * Returns the clips it saw and why it stopped: "" (the query is fully read — a short page, or
 * `onPage` said so), "ceiling" (Medal rejected the offset, so there may be more), or
 * "throttled" (rate limits we couldn't rotate away). Only these three values come back, so
 * callers can rank them against each other.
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

  /** @param {number} offset */
  const fetchPage = async (offset) => {
    // Never rejects *for a reason the walk can recover from*: a page that fails is reported as a
    // failure, so a speculative fetch the walk ends up not needing can't surface as an unhandled
    // rejection. A cancellation is the exception — swallowing it here would let a cancelled walk
    // keep looping through its remaining speculative pages.
    try {
      const response = await apiGet(
        `content?userId=${userId}&privacy=0&limit=${PAGE_SIZE}&offset=${offset}&sortDirection=${sortDirection}${filter}`,
        session,
        { signal },
      );
      if (!response.ok) {
        // walkQuery only reads this response's status, so its body is never consumed — release it.
        await drainBody(response);
        return { response, page: null };
      }
      const page = await response.json();
      return { response, page: Array.isArray(page) ? page : null };
    } catch (error) {
      // A cancellation is re-thrown rather than folded into a "throttled" answer, so the walk
      // below can report the user's Cancel as a cancellation instead of as Medal saying no.
      if (signal?.aborted) throw error;
      return { response: { status: 0, ok: false }, page: null };
    }
  };

  // Each page is ~180ms of nothing but waiting on Medal, and Medal serves several concurrent
  // requests from one guest without complaint — so keep a few fetches in flight instead of
  // reading strictly one-at-a-time. Offsets are still consumed in order and `onPage` still
  // decides when the walk stops; the pages speculation fetched past that point are dropped,
  // which is what the small overshoot costs.
  /** @type {Promise<{ response: any, page: any[] | null }>[]} */
  const inflight = [];
  let nextOffset = 0;

  // A speculative page that rejects after the walk has already returned has nobody left to await
  // it, which would be an unhandled rejection and take the process with it — so every one carries
  // its own sink. The walk still sees the rejection it's waiting for, because this is the *second*
  // handler on the promise, not a replacement for the first.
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

  fillWindow();
  for (;;) {
    // A caller that gave up (the browser closed the tab) shouldn't pay for more pages.
    // Reported separately from the three stop reasons because it says nothing about coverage.
    if (signal?.aborted) return { pages, stopReason: "", cancelled: true };

    let next;
    try {
      next = await inflight.shift();
    } catch (error) {
      // Only a cancellation reaches here — `fetchPage` absorbs everything else — and it means the
      // user stopped this walk mid-page, not that Medal refused it.
      if (signal?.aborted) return { pages, stopReason: "", cancelled: true };
      throw error;
    }
    // Ran out of offsets without ever seeing a short page: this window is as far as it goes.
    if (!next) return { pages, stopReason: "ceiling" };

    // Past Medal's ceiling the offset itself is rejected, so this window is as far as it goes.
    if (next.response.status === 400) return { pages, stopReason: "ceiling" };
    if (!next.response.ok || next.page === null) return { pages, stopReason: "throttled" };

    pages.push(next.page);
    // onPage has to see every page, including a short one, since that's where the caller folds
    // the page into its results.
    const met = onPage(next.page);
    if (next.page.length < PAGE_SIZE || met) return { pages, stopReason: "" };

    fillWindow();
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
  const result = await walkQuery(session, userId, sortDirection, options);
  // A throttled walk's guest is the one that just got 429'd — handing it back would only pass
  // the problem to whoever drew it next.
  if (result.stopReason !== "throttled") releaseSession(session);
  else session.token = "";
  return result;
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

// Rank the stop reasons so the worst one wins when several walks disagree: "throttled"
// outranks "ceiling" because both mean the list came up short, but a throttle is the more
// likely cause and the one worth retrying.
/** @type {Record<string, number>} */
const REASON_SEVERITY = { "": 0, ceiling: 1, throttled: 2 };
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
  const seen = new Set(); // contentIds already folded into the results
  const descIds = new Set(); // read by the newest-first walk
  const ascIds = new Set(); // read by the oldest-first walk
  /** @type {any[]} */
  const clips = [];

  // Folds a page into the results and hands the caller only what was genuinely new, so a caller
  // streaming the scrape live can show the pile growing without being sent the same clip twice.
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

  // Records a page for its walk and reports whether the walk should stop. Both walks share
  // `covered`, so whichever one proves the profile is fully read — by meeting the other, or by
  // running off its own end — stops the other at its next page.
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

  // Set as soon as coverage is proven, so a walk still in flight can give up at its next page.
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
        }).catch(() => ({ pages: [], stopReason: "throttled" }));
      }

      const met = crossed(descIds, ascIds, page);
      // A short page means this walk has read its whole query, which covers everything the
      // other walk was going to find.
      if (met || page.length < PAGE_SIZE) covered = true;
      return covered;
    },
  });
  // The browser gave up: hand back what we've read so far. Reported as `cancelled`, not a stop
  // reason, because it says nothing about whether the profile was fully read.
  if (newest.cancelled || signal?.aborted) {
    return { clips: sortNewest(clips), stopReason: "", cancelled: true };
  }
  if (!newest.pages.length) throw new Error("clip lookup failed");

  // A walk that stopped early reports "ceiling" or "throttled"; "" means it read the query to
  // its end or watched the other window cross its path. Either proves nothing was skipped, so
  // one of them saying so is enough — but only a walk that actually ran gets a say, otherwise
  // a walk we never started would vouch for the one that did.
  const oldest = oldestWalk ? await oldestWalk : { pages: [], stopReason: "ceiling" };
  if (newest.stopReason === "" || oldest.stopReason === "") {
    return { clips: sortNewest(clips), stopReason: "" };
  }

  // Bigger than two windows: neither end reached the other, so read it game by game. These
  // walks run one after another, so they can share a session and rotate its guest as needed —
  // signing up a fresh guest per game would trip Medal's sign-up limit instead.
  let stopReason = worse(newest.stopReason, oldest.stopReason);
  const followed = await followedCategories(userId);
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
      // Further walks can only add clips we'd have to discard anyway, and can't undo the fact
      // that we already came up short.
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
/** @param {string} userId */
async function followedCategories(userId) {
  const session = createSession();
  try {
    const response = await apiGet(`users/${userId}/categories`, session);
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

  try {
    const userId = await resolveUserId(name);
    if (!userId) return { ...empty, error: "Couldn't find that profile." };

    const { clips, stopReason } = await fetchClips(userId, options);

    // A profile with nothing on it is an answer, not a failure, so it goes in `note`: the
    // browser renders notes as ordinary status text and reserves `error` for what's worth
    // retrying. Without that split a quiet profile and a broken fetch look identical.
    if (!clips.length) return { ...empty, username: name, note: "no public clips", error: "" };

    return { username: clips[0].username, clips, note: STOP_REASONS[/** @type {keyof typeof STOP_REASONS} */ (stopReason)] ?? "", error: "" };
  } catch (/** @type {any} */ error) {
    log.error("could not read profile", { link, error: error.message });
    return { ...empty, username: name, error: "Couldn't reach Medal — please try again." };
  }
}
