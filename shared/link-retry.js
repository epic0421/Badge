// @ts-check

export const LINK_RETRY_AFTER_MS = 24 * 60 * 60_000;

/**
 * The three fields this decision reads. Deliberately not the full clip shape: both ends of the app
 * pass their own version of a clip here, and naming only what's read is what lets either do it.
 *
 * @typedef {object} LinkRetryClip
 * @property {string} [url] The video file, once obtained.
 * @property {boolean} [linkFailed] True when the link was looked for and isn't there.
 * @property {string} [linkFailedAt] When it was refused, as a UTC ISO string.
 */

/**
 * True when this clip's link is still owed a lookup.
 *
 * A clip with a url needs nothing. A clip Medal refused needs nothing *until* the wait has passed.
 *
 * A refusal whose age can't be worked out is treated as owed a lookup, which is the only safe
 * reading. That covers two cases: no time on it at all (a card written before the time was recorded,
 * or one whose refusal the server never managed to stamp), and a time that hasn't happened yet (a
 * clock that jumped backwards between the stamp and this read). The alternative in both is that the
 * clip is refused forever and nothing the user can do says otherwise.
 *
 * `now` is a parameter so a test can say "eight hours later" without waiting eight hours.
 *
 * @param {LinkRetryClip | null | undefined} clip
 * @param {number} [now]
 * @returns {boolean}
 */
export function linkIsChasable(clip, now = Date.now()) {
  if (!clip || clip.url) return false;
  if (clip.linkFailed !== true) return true;
  const at = Date.parse(clip.linkFailedAt ?? "");
  if (!Number.isFinite(at) || at > now) return true;
  return now - at >= LINK_RETRY_AFTER_MS;
}
