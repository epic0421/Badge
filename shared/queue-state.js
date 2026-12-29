// @ts-check

/** @typedef {"done" | "downloading" | "failed" | "queued" | "waiting"} ClipState */

/** @type {{ key: ClipState | "all", label: string }[]} */
export const CHIPS = [
  { key: "all", label: "All" },
  { key: "queued", label: "Queued" },
  { key: "downloading", label: "Downloading" },
  { key: "failed", label: "Failed" },
  { key: "waiting", label: "Waiting for link" },
];

/**
 * @param {Record<string, any>} clip
 * @param {Map<number, unknown>} [activeTasks]
 * @returns {ClipState}
 */
export function clipState(clip, activeTasks = new Map()) {
  if (clip.failed === true) return "failed";
  if (typeof clip.index === "number" && activeTasks.has(clip.index)) return "downloading";
  if (clip.savedAs) return "done";
  if (!clip.url) return "waiting";
  return "queued";
}

/**
 * @param {Record<string, any>[]} clips
 * @param {Map<number, unknown>} [activeTasks]
 * @returns {Record<ClipState | "all", number>}
 */
export function stateCounts(clips, activeTasks = new Map()) {
  const counts = /** @type {Record<ClipState | "all", number>} */ ({ all: clips.length, queued: 0, downloading: 0, failed: 0, waiting: 0 });
  for (const clip of clips) counts[clipState(clip, activeTasks)] += 1;
  return counts;
}
