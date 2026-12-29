// @ts-check

import { matchesFilter } from "../lib/filter.js";
import { clipState } from "@shared/queue-state.js";

export { stateCounts } from "@shared/queue-state.js";

/** @typedef {import("../app/state.js").Clip} Clip */
/** @typedef {"done" | "downloading" | "failed" | "queued" | "waiting"} ClipState */

/**
 * The clips the list should show: the chip's state, and the search box's words.
 *
 * @param {Clip[]} clips
 * @param {string[]} filterTerms
 * @param {ClipState | "all"} chip
 * @param {Map<number, { bytes: number, total: number }>} activeTasks
 */
export function visibleClips(clips, filterTerms, chip, activeTasks) {
  /** @param {Clip} clip */
  const matchesChip = (clip) => chip === "all" || clipState(clip, activeTasks) === chip;
  const shown = clips.filter((clip) => matchesChip(clip) && matchesFilter(clip, filterTerms));
  const fetching = shown.filter((clip) => clipState(clip, activeTasks) === "downloading");
  if (fetching.length === 0) return shown;
  return fetching.concat(shown.filter((clip) => clipState(clip, activeTasks) !== "downloading"));
}

/** @param {Clip[]} clips */
export function failedClips(clips) {
  return clips.filter((clip) => clip.failed === true);
}
