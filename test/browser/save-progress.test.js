import { test } from "node:test";
import assert from "node:assert/strict";

import { createProgress } from "../../public/js/app/save-progress.js";

// The reload case, which is the only reason `shouldPaint` exists. A page that comes back mid-batch
// doesn't yet know whether the job it found is still running, so the bar is held back until the
// snapshot's `running` flag answers that.
//
// Holding it back is right, but the events that arrive during the hold are otherwise thrown away:
// they're folded into the counts and the paint is skipped, and nothing redraws them. The bar then
// stays hidden until the *next* event happens to arrive — which is the flicker this guards.

const draws = () => {
  const seen = [];
  return { seen, draw: (fraction, text) => seen.push({ fraction, text }) };
};

test("a held-back tracker still counts what it was sent", () => {
  const { seen, draw } = draws();
  let painting = false;
  const progress = createProgress(0, draw, () => painting);

  progress.onEvent({ status: "snapshot", total: 10, done: 3, failed: 1, active: [{ index: 4, file: "c.mp4" }] });
  progress.onEvent({ status: "done", index: 4 });

  assert.deepEqual(seen, [], "nothing may be drawn while the bar is held back");
  assert.equal(progress.done(), 4, "but the counts have to be kept");
  assert.equal(progress.failed(), 1);
});

test("paint() draws the counts collected during the hold", () => {
  const { seen, draw } = draws();
  let painting = false;
  const progress = createProgress(0, draw, () => painting);

  progress.onEvent({ status: "snapshot", total: 10, done: 3, failed: 1, active: [{ index: 4, file: "c.mp4" }] });
  progress.onEvent({ status: "done", index: 4 });

  painting = true;
  progress.paint();

  assert.equal(seen.length, 1, "the bar is drawn as soon as it's allowed, not on the next event");
  // 4 of 10 finished (3 done + 1 failed from the snapshot, plus the clip that just landed).
  // 5 of 10 finished: the snapshot's 3 done + 1 failed, plus the clip that just landed.
  assert.equal(seen[0].fraction, 0.5);
  assert.equal(seen[0].text, "Downloaded 5/10");
});

test("paint() is a no-op while still held back", () => {
  const { seen, draw } = draws();
  const progress = createProgress(0, draw, () => false);

  progress.onEvent({ status: "snapshot", total: 5, done: 2, failed: 0, active: [] });
  progress.paint();

  assert.deepEqual(seen, [], "an explicit paint must not override the hold");
});

test("a batch with nothing finished yet still shows a moving bar", () => {
  // `total` is 0 until the snapshot lands, and 0/0 would be NaN — the bar is meant to read as
  // "working" rather than as an empty track.
  const { seen, draw } = draws();
  const progress = createProgress(0, draw);

  progress.onEvent({ status: "start", index: 0, name: "first" });
  assert.equal(seen[0].fraction, 1, "an unknown total paints as fully working");
  assert.match(seen[0].text, /Downloading 0\/0/);
});
