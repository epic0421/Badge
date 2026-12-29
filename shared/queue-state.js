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
 * The visible badge label, shared by the server's first HTML and the browser renderer.
 *
 * @param {Record<string, any>} clip
 * @param {ClipState} state
 * @param {Map<number, any>} [activeTasks]
 * @returns {string}
 */
export function badgeText(clip, state, activeTasks = new Map()) {
  if (state === "downloading") {
    const task = clip.index === undefined ? undefined : activeTasks.get(clip.index);
    const percent = task && task.total > 0 ? Math.min(100, Math.round((task.bytes / task.total) * 100)) : null;
    return percent === null ? "Downloading" : `Downloading ${percent}%`;
  }
  if (state === "failed") return "Failed";
  if (state === "done") return "Done";
  if (state === "waiting") return "Waiting for link";
  return "Queued";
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
