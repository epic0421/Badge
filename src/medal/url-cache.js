// @ts-check

/**
 * What `resolveVideoUrlOnce` settles to: `{ url }` when the run answered (with `""` meaning Medal
 * refused), or `{ error }` when it threw.
 *
 * @typedef {{ url: string } | { error: unknown }} UrlResolution
 */

const EXPIRY = /[?&]auth=exp=(\d+)/;

const SAFETY_MARGIN_MS = 60_000;

const MAX_ENTRIES = 4000;

/** When this url stops working, in ms since the epoch — or 0 if it doesn't say. */
/** @param {string} url */
function expiryOf(url) {
  const match = EXPIRY.exec(url);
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
