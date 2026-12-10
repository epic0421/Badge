import { test } from "node:test";
import assert from "node:assert/strict";

import { applyEvent, progressLabel } from "../../public/js/app/download.js";

const fresh = () => ({ ok: 0, failed: 0, total: 0, running: true, cancelled: false });

test("a snapshot seeds the totals a late viewer never saw", () => {
  const counts = fresh();
  applyEvent({ status: "snapshot", total: 10, done: 4, failed: 1, active: [] }, counts);

  assert.equal(counts.total, 10);
  assert.equal(counts.ok, 4);
  assert.equal(counts.failed, 1);
  assert.equal(counts.running, true);
});

test("a snapshot for a batch that finished while the page was away says so", () => {
  // The whole point of `running`: a returning page must report the outcome rather than lock itself
  // around a stream that ends one line later.
  const counts = fresh();
  applyEvent({ status: "snapshot", total: 4, done: 4, running: false }, counts);
  assert.equal(counts.running, false);

  applyEvent({ status: "snapshot", total: 4, done: 2, running: true }, counts);
  assert.equal(counts.running, true);
});

test("a snapshot without `running` is treated as live", () => {
  // An older server omits the field; assuming "finished" would strand a live download with no bar.
  const counts = fresh();
  applyEvent({ status: "snapshot", total: 3, done: 1 }, counts);
  assert.equal(counts.running, true);
});

test("a cancelled snapshot is remembered as cancelled", () => {
  const counts = fresh();
  applyEvent({ status: "snapshot", total: 3, done: 1, cancelled: true, running: false }, counts);
  assert.equal(counts.cancelled, true);
});

test("the server's batch line is the last word on the counts", () => {
  const counts = fresh();
  applyEvent({ status: "snapshot", total: 5, done: 2 }, counts);
  applyEvent({ status: "done", index: 2 }, counts);
  applyEvent({ status: "batch", ok: 5, failed: 0 }, counts);

  assert.deepEqual(counts.batch, { status: "done", ok: 5, failed: 0 });
});

test("a cancelled batch line keeps its status", () => {
  const counts = fresh();
  applyEvent({ status: "batch", ok: 1, failed: 0, cancelled: true }, counts);
  assert.deepEqual(counts.batch, { status: "cancelled", ok: 1, failed: 0 });
});

// ---- progressLabel ----

test("the caption names the .mp4 filename from the very first line", () => {
  // A `start` line carries both the raw title (`name`) and the saved filename (`file`). The
  // caption must pick `file`: preferring the title makes it change the moment bytes start
  // flowing, because `progress` lines carry only `file` — that flip is the pop-in.
  const start = { index: 0, name: "Minecraft EpicOOF", file: "Minecraft_EpicOOF.mp4", status: "start" };
  assert.equal(progressLabel(0, 4, [start]), "Downloading 0/4 — Minecraft_EpicOOF.mp4");

  // The first `progress` line for the same clip must produce the identical caption.
  const progress = { index: 0, file: "Minecraft_EpicOOF.mp4", status: "progress", bytes: 1024, total: 4096 };
  assert.equal(progressLabel(0, 4, [progress]), "Downloading 0/4 — Minecraft_EpicOOF.mp4");
});

test("a clip with no filename falls back to its title", () => {
  // Defensive: `file` is always present today, but a line missing it shouldn't render "undefined".
  assert.equal(progressLabel(1, 3, [{ index: 0, name: "just a title" }]), "Downloading 1/3 — just a title");
});

test("the caption drops the filename once nothing is in flight", () => {
  assert.equal(progressLabel(4, 4, []), "Downloaded 4/4");
});
