// @ts-check

export const LINK_RETRY_AFTER_MS = 24 * 60 * 60_000;

/**
 * @typedef {object} LinkRetryClip
 * @property {string} [url]
 * @property {boolean} [linkFailed]
 * @property {string} [linkFailedAt]
 */

/**
 * Whether a clip still needs a link lookup.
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
