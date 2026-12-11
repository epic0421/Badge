import { test } from "node:test";
import assert from "node:assert/strict";

import { createProgress } from "../../public/js/app/save-progress.js";

// The reload case, which is the only reason `shouldPaint` exists. A page that comes back mid-batch
// doesn't yet know whether the job it found is still running, so the bar is held back until the
// snapshot's `running` flag answers that.
//
// Holding it back is right, but the snapshots that arrive during the hold are otherwise thrown away:
// they're folded into the counts and the paint is skipped, and nothing redraws them. The bar then
// stays hidden until the *next* poll — a second and a half of a page that looks like it lost the
// download, which is the flicker this guards.

const draws = () => {
  const seen = [];
  return { seen, draw: (fraction, text) => seen.push({ fraction, text }) };
};

const snapshot = (over = {}) => ({ job: "j1", total: 10, done: 3, failed: 1, active: [], running: true, ...over });

test("a held-back tracker still counts what it was sent", () => {
  const { seen, draw } = draws();
  let painting = false;
  const progress = createProgress(0, draw, () => painting);

  progress.onSnapshot(snapshot({ active: [{ index: 4, file: "c.mp4" }] }));

  assert.deepEqual(seen, [], "nothing may be drawn while the bar is held back");
  assert.equal(progress.done(), 3, "but the counts have to be kept");
  assert.equal(progress.failed(), 1);
});

test("paint() draws the counts collected during the hold", () => {
  const { seen, draw } = draws();
  let painting = false;
  const progress = createProgress(0, draw, () => painting);

  progress.onSnapshot(snapshot());

  painting = true;
  progress.paint();

  assert.equal(seen.length, 1, "the bar is drawn as soon as it's allowed, not on the next poll");
  // 4 of 10 finished: the snapshot's 3 done + 1 failed.
  assert.equal(seen[0].fraction, 0.4);
  assert.equal(seen[0].text, "Downloaded 4/10");
});

test("paint() is a no-op while still held back", () => {
  const { seen, draw } = draws();
  const progress = createProgress(0, draw, () => false);

  progress.onSnapshot(snapshot({ total: 5, done: 2, failed: 0 }));
  progress.paint();

  assert.deepEqual(seen, [], "an explicit paint must not override the hold");
});

test("a batch with no total yet still shows a moving bar", () => {
  // `total` is 0 until the first snapshot lands, and 0/0 would be NaN — the bar is meant to read as
  // "working" rather than as an empty track.
  const { seen, draw } = draws();
  const progress = createProgress(0, draw);

  progress.onSnapshot(snapshot({ total: 0, done: 0, failed: 0, active: [{ index: 0, name: "first" }] }));
  assert.equal(seen[0].fraction, 1, "an unknown total paints as fully working");
  assert.match(seen[0].text, /Downloading 0\/0/);
});

test("the caption names the clip that's in flight", () => {
  const { seen, draw } = draws();
  const progress = createProgress(2, draw);

  progress.onSnapshot(snapshot({ total: 2, done: 0, failed: 0, active: [{ index: 0, file: "A.mp4" }] }));
  assert.equal(seen[0].text, "Downloading 0/2 — A.mp4");

  // A snapshot with nothing in flight — the gap between two clips, which polling is far more likely
  // to catch than a stream was — must not leave the previous clip's name on screen.
  progress.onSnapshot(snapshot({ total: 2, done: 1, failed: 0, active: [] }));
  assert.equal(seen[1].text, "Downloaded 1/2");
});

test("every snapshot redraws, because each one is the whole state", () => {
  const { seen, draw } = draws();
  const progress = createProgress(4, draw);

  progress.onSnapshot(snapshot({ total: 4, done: 1, failed: 0 }));
  progress.onSnapshot(snapshot({ total: 4, done: 2, failed: 0 }));
  progress.onSnapshot(snapshot({ total: 4, done: 2, failed: 1 }));

  assert.deepEqual(
    seen.map((d) => d.fraction),
    [0.25, 0.5, 0.75],
    "the bar follows the snapshots rather than accumulating what this page happened to see",
  );
});
