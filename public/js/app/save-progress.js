// The save progress bar, for one viewer.
//
// Lives apart from main.js so the ordering below can be unit-tested: the bug it guards is an
// ordering bug, and it's invisible without a test because it only shows as a bar that flickers off
// for a moment on a reload.

import { progressLabel } from "./download.js";

/**
 * Tracks a batch's progress for one viewer. The counts come from the stream rather than from what
 * this viewer happened to see: a job holds counters, not a log, so a page that arrives halfway
 * through is sent a snapshot of the totals and only the events after it.
 *
 * `draw(fraction, text)` is how the bar is actually moved, passed in rather than imported so this
 * stays free of the DOM.
 *
 * `shouldPaint` can hold the bar back: a page that attaches on reload doesn't know yet whether the
 * job it found is still running, and drawing a bar for a batch that ends a line later is a flash,
 * not progress. The counts are still collected either way, so the closing report is accurate — and
 * `paint()` lets a caller draw them once the answer is known.
 */
export function createProgress(totalHint, draw, shouldPaint = () => true) {
  let total = totalHint;
  let done = 0;
  let failed = 0;
  // Clips being fetched right now, so the caption can name one and show its byte count.
  const current = new Map();

  const paint = () => {
    if (!shouldPaint()) return;
    const finished = done + failed;
    const active = [...current.values()];
    draw(total ? finished / total : 1, progressLabel(finished, total, active));
  };

  const onEvent = (event) => {
    switch (event.status) {
      case "snapshot":
        total = Number(event.total) || total;
        done = Number(event.done) || 0;
        failed = Number(event.failed) || 0;
        for (const active of event.active || []) current.set(active.index, active);
        break;
      case "done":
        done += 1;
        current.delete(event.index);
        break;
      case "error":
        failed += 1;
        current.delete(event.index);
        break;
      // The only two lines that carry an `index` without a terminal status: a clip starting, or a
      // clip reporting bytes. Anything else is ignored rather than filed here — the closing
      // `batch` line has no `index`, and storing it under `undefined` puts a second entry in
      // `current` whose `file` is missing, so the caption the next paint builds reads
      // "Downloading 2/2 — undefined".
      case "start":
      case "progress":
        current.set(event.index, event);
        break;
      default:
        return;
    }
    paint();
  };

  return { onEvent, paint, done: () => done, failed: () => failed };
}
