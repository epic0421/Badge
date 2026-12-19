// @ts-check
// The save progress bar, for one viewer.
//
// Lives apart from main.js so the ordering below can be unit-tested: getting it wrong only shows as a
// bar that flickers off for a moment on a reload, which no test catches without this being importable.

import { progressLabel } from "./download.js";

/**
 * Draws a batch's progress for one viewer, from the snapshots the poller brings back.
 *
 * A snapshot is the whole state — totals, and the clips in flight right now — so this is a renderer
 * rather than a folder: it never accumulates, and any one snapshot is enough to draw the bar on its
 * own. That's what makes a missed poll cost nothing.
 *
 * `draw(fraction, text)` is how the bar is actually moved, passed in rather than imported so this
 * stays free of the DOM.
 *
 * `shouldPaint` can hold the bar back: a page that attaches on reload doesn't know yet whether the
 * job it found is still running, and drawing a bar for a batch that's already over is a flash, not
 * progress. The counts are still kept either way, so the closing report is accurate — and `paint()`
 * lets a caller draw them once the answer is known.
 */
/**
 * @param {number} totalHint
 * @param {(fraction: number, text: string) => void} draw
 * @param {() => boolean} [shouldPaint]
 */
export function createProgress(totalHint, draw, shouldPaint = () => true) {
  let total = totalHint;
  let done = 0;
  let failed = 0;
  // Clips being fetched right now, so the caption can name one and show its byte count.
  /** @type {{ file?: string, name?: string, bytes?: number, total?: number }[]} */
  let active = [];

  const paint = () => {
    if (!shouldPaint()) return;
    const finished = done + failed;
    draw(total ? finished / total : 1, progressLabel(finished, total, active));
  };

  /** @param {Record<string, unknown>} snapshot */
  const onSnapshot = (snapshot) => {
    total = Number(snapshot.total) || total;
    done = Number(snapshot.done) || 0;
    failed = Number(snapshot.failed) || 0;
    active = Array.isArray(snapshot.active) ? snapshot.active : [];
    paint();
  };

  return { onSnapshot, paint, done: () => done, failed: () => failed };
}
