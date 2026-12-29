// @ts-check

export { visibleClips, stateCounts } from "@shared/queue-state.js";

/** @typedef {import("../app/state.js").Clip} Clip */
/** @typedef {"done" | "downloading" | "failed" | "queued" | "waiting"} ClipState */

/** @param {Clip[]} clips */
export function failedClips(clips) {
  return clips.filter((clip) => clip.failed === true);
}
