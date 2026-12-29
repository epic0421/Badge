// @ts-check

import { progressLabel } from "./download.js";

/**
 * Draws progress from each snapshot without accumulating state. `draw` is injected to keep this
 * module DOM-free; `shouldPaint` can suppress a stale finished-batch flash while counts are retained.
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
