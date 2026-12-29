// @ts-check

import { clipKey } from "../../../shared/medal-links.js";

/** @typedef {import("./state.js").Clip} Clip */

/** @param {Map<string, Clip[]>} map @param {Clip} clip */
function bucketByClipKey(map, clip) {
  const key = clipKey(clip.link);
  if (!key) return;
  if (!map.has(key)) map.set(key, []);
  map.get(key)?.push(clip);
}

/**
 * Build the indexes shared by the queue and done-list merge paths.
 *
 * @param {Clip[]} queue
 * @param {Clip[]} done
 */
export function createCardIndex(queue, done) {
  /** @type {Map<string, Clip[]>} */
  const recorded = new Map();
  /** @type {Map<string, Clip[]>} */
  const queued = new Map();
  /** @type {Map<string, Clip>} */
  const byDoneId = new Map();
  for (const clip of done) {
    bucketByClipKey(recorded, clip);
    if (clip.doneId) byDoneId.set(clip.doneId, clip);
  }
  for (const clip of queue) bucketByClipKey(queued, clip);
  /** @type {Set<Clip>} */
  const claimed = new Set();
  return { recorded, queued, byDoneId, claimed };
}

/**
 * Take the first unclaimed card for a key, preserving object identity.
 *
 * @param {Map<string, Clip[]>} map
 * @param {string} key
 * @param {Set<Clip>} claimed
 * @returns {Clip | null}
 */
export function takeUnclaimed(map, key, claimed) {
  const list = map.get(key);
  if (!list) return null;
  for (const clip of list) {
    if (!claimed.has(clip)) {
      claimed.add(clip);
      return clip;
    }
  }
  return null;
}
