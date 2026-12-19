// @ts-check
// A short-lived cache of the signed media urls Medal hands out.
//
// Resolving a disguised clip's real file costs a whole clip page (~285 KB) against a rate limit
// of roughly seven a second, and 1,323 of a 1,440-clip profile are disguised — so this is the
// most expensive per-clip request in the app. Anything that stops us paying for the same clip
// twice is worth having: the browser re-resolves a queue after a reload, a download retries
// a clip it already looked up, and the same link can arrive from two different passes.
//
// Two halves, because they stop two different wastes:
//
//   the cache   — a clip resolved *earlier* is free now.
//   the dedupe  — a clip being resolved *right now* by two callers is paid for once.
//
// The cache can't help the second case: it's only written when a page comes back, so two passes
// that overlap in time each buy the same page. That overlap is routine — the fetch job's link walk
// and a download retry can land on the same rate-limited clip at once (see ../jobs/add-jobs.js).
//
// The expiry is not guessed. Every signed url Medal gives carries its own deadline, nested inside
// an `auth` parameter:
//
//     https://cdn.medal.tv/mediac/abc.mp4?auth=exp=1796679872~data=…~hmac=…
//
// so an entry is dropped at the moment its url actually stops working. That matters because the
// lifetimes are not one number: measured against the live API, a content list's `contentUrl` is
// signed for exactly an hour, while a thumbnail, a single clip's `contentUrl`, and every url
// obtained from a clip page are signed for about six (measured between 5.7 and 6.5 hours).
// Reading the deadline out of the url means neither figure is hardcoded here, and a change on
// Medal's side can't leave us serving dead links.

/**
 * What `resolveVideoUrlOnce` settles to: `{ url }` when the run answered (with `""` meaning Medal
 * refused), or `{ error }` when it threw.
 *
 * @typedef {{ url: string } | { error: unknown }} UrlResolution
 */

// A url is only worth remembering if we can tell when it dies. An unsigned url would be a
// permanent entry with unknown validity, which is worse than no cache at all.
const EXPIRY = /[?&]auth=exp=(\d+)/;

// Stop serving an entry slightly early: a url with two seconds of signature left is a url that
// expires part way through the download it was fetched for.
const SAFETY_MARGIN_MS = 60_000;

// Enough for the largest profile this app reads (a profile is capped well below this), so a
// normal session never evicts anything it still wants. At ~300 bytes an entry this is a couple
// of megabytes at worst.
const MAX_ENTRIES = 4000;

/** When this url stops working, in ms since the epoch — or 0 if it doesn't say. */
/** @param {string} url */
function expiryOf(url) {
  const match = EXPIRY.exec(url);
  // `exp` is in seconds; the cache works in milliseconds like everything else here.
  return match ? Number(match[1]) * 1000 - SAFETY_MARGIN_MS : 0;
}

/**
 * A clip-id-keyed cache of one string per clip, expiring each entry on its url's own deadline.
 *
 * Eviction is least-recently-used: reading an entry re-inserts it, and a Map iterates in
 * insertion order, so the entries nobody has asked for in a while are the ones that go. That
 * matters for a user paging back and forth through a big queue — a plain FIFO would evict
 * exactly the clips they keep coming back to.
 */
/** @typedef {{ url: string, expiresAt: number }} UrlEntry */

function createUrlCache() {
  /** @type {Map<string, UrlEntry>} */
  const entries = new Map();

  return {
    /** The remembered url for `clipId`, or "" if there's nothing still valid. */
    /** @param {string} clipId */
    get(clipId) {
      if (!clipId) return "";
      const entry = entries.get(clipId);
      if (!entry) return "";
      if (entry.expiresAt <= Date.now()) {
        entries.delete(clipId);
        return "";
      }
      entries.delete(clipId);
      entries.set(clipId, entry);
      return entry.url;
    },

    /**
     * Remembers `url` for `clipId`. An empty url is not cached: it means "Medal wouldn't give
     * it", which is worth retrying rather than holding for six hours.
     *
     * @param {string} clipId
     * @param {string} url
     */
    set(clipId, url) {
      if (!clipId || typeof url !== "string" || !url) return;
      const expiresAt = expiryOf(url);
      if (!expiresAt) return;

      entries.set(clipId, { url, expiresAt });
      while (entries.size > MAX_ENTRIES) {
        const oldest = entries.keys().next().value;
        if (oldest === undefined) break;
        entries.delete(oldest);
      }
    },

    /** Test hook: forget everything. */
    clear() {
      entries.clear();
    },
  };
}

const videoUrls = createUrlCache();

/**
 * Resolutions currently in flight, one promise per clip id.
 *
 * `produce` runs for the first caller and everyone who arrives while it's still running awaits
 * the same promise — otherwise two overlapping passes each pay the full ~285 KB for one clip.
 *
 * The entry is dropped the moment the resolution settles, so a later caller gets a fresh attempt
 * rather than a stale answer: a failure must not be remembered, and a success is already in the
 * cache by then.
 */
/** @type {Map<string, Promise<UrlResolution>>} */
const inFlight = new Map();

/**
 * Runs `produce` for `clipId`, or joins the run already happening for it.
 *
 * Always resolves — a failure arrives as `{ error }` rather than a rejection. That's not a
 * convenience: the two callers read a failure differently and both are right. For `clipPageUrl`,
 * `""` means "Medal refused this clip" and a throw means "nobody answered", and the two lead to
 * different verdicts (see `askForUrl` in ../jobs/add-jobs.js); for `realVideoUrl` both are just
 * `""`. One *rejected* promise would hand whichever caller joined second the other's policy — so
 * the failure travels as a value, and each caller turns it back into the answer it means.
 *
 * Resolves to `{ url }` when the run produced a url (`""` meaning Medal refused), `{ error }` when
 * it threw.
 *
 * @param {string} clipId
 * @param {() => Promise<string>} produce
 * @returns {Promise<UrlResolution>}
 */
export function resolveVideoUrlOnce(clipId, produce) {
  const running = inFlight.get(clipId);
  if (running) return running;

  const settled = Promise.resolve()
    .then(async () => ({ url: await produce() }))
    .catch((error) => ({ error }))
    .finally(() => inFlight.delete(clipId));
  inFlight.set(clipId, settled);
  return settled;
}

/** The still-valid url already remembered for this clip, or "". */
/** @param {string} clipId */
export function cachedVideoUrl(clipId) {
  return videoUrls.get(clipId);
}

/** Remembers a resolved url so the next lookup of the same clip is free. */
/**
 * @param {string} clipId
 * @param {string} url
 */
export function rememberVideoUrl(clipId, url) {
  videoUrls.set(clipId, url);
}

/** Test hook: forget everything, including any resolution in flight. */
export function clearUrlCache() {
  videoUrls.clear();
  inFlight.clear();
}
