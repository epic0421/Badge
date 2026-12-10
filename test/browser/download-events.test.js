import { test } from "node:test";
import assert from "node:assert/strict";

import { applyEvent, progressLabel, startDownload, watchRunningDownload } from "../../public/js/app/download.js";

const fresh = () => ({ ok: 0, failed: 0, total: 0, running: true, cancelled: false });

/** An NDJSON Response whose body is `lines`. */
const ndjson = (lines, status = 200) =>
  new Response(lines.map((line) => `${JSON.stringify(line)}\n`).join(""), {
    status,
    headers: { "content-type": "application/x-ndjson" },
  });

/** Installs a fake `fetch` for one test and records what it saw. */
function stubFetch(routes) {
  const seen = [];
  const previous = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    const method = (options.method || "get").toUpperCase();
    seen.push({ method, url, body: options.body });
    const handler = routes[`${method} ${url}`];
    if (handler) return handler;
    throw new Error(`unexpected fetch: ${method} ${url}`);
  };
  return { seen, restore: () => (globalThis.fetch = previous) };
}

const CLIPS = [{ link: "https://medal.tv/clips/abc", name: "A clip", url: "https://cdn.medal.tv/a.mp4" }];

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

test("a batch line that never ran carries its reason", () => {
  // A batch whose output folder couldn't be created reports every clip as failed. Reporting only
  // the counts would tell the user "0 saved, 12 failed" and hide the one fixable fact: the folder.
  const counts = fresh();
  applyEvent({ status: "batch", ok: 0, failed: 12, cancelled: false, error: "Could not create the output folder" }, counts);
  assert.deepEqual(counts.batch, { status: "done", ok: 0, failed: 12, message: "Could not create the output folder" });
});

test("a batch line without an error gets no message", () => {
  const counts = fresh();
  applyEvent({ status: "batch", ok: 3, failed: 0, cancelled: false }, counts);
  assert.equal("message" in counts.batch, false, "an ordinary batch must not look like a failure");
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

// ---- the two job-handling paths a second tab and a reload take ----

test("a second tab is told the batch is someone else's, not that its own clips saved", async () => {
  // The bug this guards: a 409 used to be read as a stream error, and the page quietly followed the
  // batch already running. It then reported "Saved N clips" from *that* batch's counts while the
  // clips the user had just ticked were never fetched.
  const api = stubFetch({ "POST /download": new Response("A download is already running.", { status: 409 }) });
  try {
    const download = startDownload(CLIPS);
    assert.deepEqual(await download.ready, { status: "busy" });
    assert.deepEqual(await download.promise, { status: "busy" });
  } finally {
    api.restore();
  }
});

test("a reload re-attaches to the batch still running on the server", async () => {
  const api = stubFetch({
    "GET /download": ndjson([
      { status: "snapshot", job: "j9", total: 5, done: 2, failed: 0, running: true, active: [] },
      { index: 2, file: "c.mp4", status: "done" },
      { status: "batch", job: "j9", ok: 5, failed: 0, cancelled: false },
    ]),
  });
  try {
    const watched = watchRunningDownload();
    const ready = await watched.ready;
    assert.equal(ready.status, "attached");
    assert.equal(ready.job, "j9", "the id is needed so Cancel stops this batch");
    assert.equal(ready.total, 5, "the snapshot seeds totals this page never saw happen");
    assert.equal(ready.running, true);

    assert.deepEqual(await watched.promise, { status: "done", ok: 5, failed: 0 });
    assert.deepEqual(api.seen.map((r) => `${r.method} ${r.url}`), ["GET /download"], "watching must not start a batch");
  } finally {
    api.restore();
  }
});

test("a reload with nothing running loads idle rather than as an error", async () => {
  const api = stubFetch({ "GET /download": new Response("no job", { status: 404 }) });
  try {
    const watched = watchRunningDownload();
    assert.deepEqual(await watched.ready, { status: "idle" });
    assert.equal((await watched.promise).status, "idle");
  } finally {
    api.restore();
  }
});

test("a reload that arrives after the batch already finished reports the outcome", async () => {
  // The snapshot's `running: false` is what stops the page locking itself around a stream that ends
  // one line later.
  const api = stubFetch({
    "GET /download": ndjson([
      { status: "snapshot", job: "j8", total: 3, done: 3, failed: 0, running: false, cancelled: false },
      { status: "batch", job: "j8", ok: 3, failed: 0, cancelled: false },
    ]),
  });
  try {
    const watched = watchRunningDownload();
    assert.equal((await watched.ready).running, false);
    assert.deepEqual(await watched.promise, { status: "done", ok: 3, failed: 0 });
  } finally {
    api.restore();
  }
});
