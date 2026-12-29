// @ts-check

import { matchesFilter } from "./filter.js";

/** @typedef {"done" | "downloading" | "failed" | "queued" | "waiting"} ClipState */

/** @type {{ key: ClipState | "all", label: string }[]} */
export const STATE_FILTERS = [
  { key: "all", label: "All" },
  { key: "queued", label: "Queued" },
  { key: "downloading", label: "Downloading" },
  { key: "failed", label: "Failed" },
  { key: "waiting", label: "Waiting for link" },
];

export const SIZE_STATUS_TEXT = "size status";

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

/**
 * Apply the state filter and title filter, keeping active downloads at the front.
 *
 * @param {Record<string, any>[]} clips
 * @param {string[]} filterTerms
 * @param {ClipState | "all"} stateFilter
 * @param {Map<number, unknown>} [activeTasks]
 * @returns {Record<string, any>[]}
 */
export function visibleClips(clips, filterTerms, stateFilter, activeTasks = new Map()) {
  const shown = clips.filter((clip) =>
    (stateFilter === "all" || clipState(clip, activeTasks) === stateFilter) && matchesFilter(clip, filterTerms),
  );
  const fetching = shown.filter((clip) => clipState(clip, activeTasks) === "downloading");
  if (fetching.length === 0) return shown;
  return fetching.concat(shown.filter((clip) => clipState(clip, activeTasks) !== "downloading"));
}

/**
 * Whether every queued clip already has a usable download URL.
 *
 * @param {Record<string, any>[]} clips
 * @returns {boolean}
 */
export function allClipsHaveUrls(clips) {
  return clips.length > 0 && clips.every((clip) => Boolean(clip.url));
}
