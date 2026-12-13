import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Sizing a collection is a CDN round trip per clip, and it used to happen inside the page — so a tab
// that closed halfway through had paid for every probe already made and got nothing to show for it.
// These cases are about the two promises that make the job worth anything: a measured size is written
// into the *stored* grid the moment it's known, and a second caller joins the pass rather than starting
// a second one over the same CDNs.
//
// The third thing worth pinning is the one thing that is *not* written: a probe this pass cancelled
// comes back 0, and recording that as "asked, and there's no answer" would settle the clip for good.
//
// Stamping goes to the grid singleton, which persists to DATA_DIR. Point it at a throwaway folder so a
// stamp here can't create a `data/` folder in the repo.
const STATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "badge-sizes-state-"));
process.env.DATA_DIR = STATE_DIR;

const {
  startSizeJob,
  findJob,
  runningJob,
  cancelSizeJob,
  shutdownJobs,
  snapshotPayload,
  activeSizeJobCount,
  resetSizeJobs,
} = await import("../../src/jobs/size-jobs.js");
const { collectionStore } = await import("../../src/collection/store.js");

const CDN = "https://cdn.medal.tv/mediac";
const link = (id) => `https://medal.tv/clips/${id}`;
const url = (id) => `${CDN}/${id}.mp4?auth=exp=9999999999~hmac=abc`;
const clipIdOf = (href) => href.match(/clips\/([^/?#]+)/)?.[1] ?? "";

/**
 * Stubs the CDN's range request. `size(id)` is what a clip's file reports, or 0 for a CDN that won't
 * say. `delay(id)` makes a probe slow, which is how a case gets a pass that's still running.
 * `status(id)` answers with something other than a file, which is how a case gets a probe that never
 * learned anything.
 */
function stubCdn(size = () => 2_048, { delay = () => 0, status = () => 206 } = {}) {
  const original = globalThis.fetch;
  const asked = [];
  let inFlight = 0;

  globalThis.fetch = async (href, options = {}) => {
    const id = href.match(/mediac\/([^/?#]+)\.mp4/)?.[1] ?? "";
    asked.push(id);
    const wait = delay(id);
    if (wait) {
      inFlight += 1;
      await new Promise((resolve) => setTimeout(resolve, wait));
      inFlight -= 1;
    }
    const code = await status(id);
    if (code !== 206) {
      // An error page: a few hundred bytes of HTML, whose length is nothing to do with the clip.
      return new Response("x".repeat(400), { status: code, headers: { "content-length": "400" } });
    }
    // A probe asks for one byte and reads the total out of `content-range`.
    const bytes = await size(id);
    return new Response(new Uint8Array(1), {
      status: 206,
      headers: { "content-range": `bytes 0-0/${bytes}`, "content-length": "1" },
    });
  };

  return { asked, busy: () => inFlight, restore: () => (globalThis.fetch = original) };
}

/** Puts `ids` on the grid with a url each, which is what makes a clip worth sizing. */
function seed(ids) {
  collectionStore.addClips(ids.map((id) => ({ link: link(id), title: `clip ${id}`, url: url(id) })));
}

function reset() {
  resetSizeJobs();
  collectionStore.reset();
}

/** Waits for a pass's own workers to come home, so a case never hands the next one a job in flight. */
async function settle(job) {
  await job.settled;
  return findJob(job.id);
}

const storedSize = (id) => collectionStore.get().find((card) => clipIdOf(card.link) === id)?.size;

test("a measured size is in the stored grid the moment it's known, not only in the answer", async () => {
  reset();
  seed(["aaa", "bbb"]);
  const cdn = stubCdn();
  try {
    const { job } = startSizeJob(null);
    await settle(job);

    // This is the whole point of the job: a tab that closed mid-pass finds these numbers on its next
    // load, because the server wrote them as it learned them.
    assert.equal(storedSize("aaa"), 2_048);
    assert.equal(storedSize("bbb"), 2_048);
    assert.ok(collectionStore.get().every((card) => card.probed === true), "and settled, so the next pass skips them");
    assert.equal(snapshotPayload(findJob(job.id)).sizes.length, 2);
  } finally {
    cdn.restore();
  }
});

test("a pass with no links covers every clip the grid owes, and skips the ones already settled", async () => {
  reset();
  seed(["aaa", "bbb"]);
  // A clip the page already closed out at 0 — Medal wouldn't link it, so there's nothing to ask.
  collectionStore.addClips([{ link: link("nolink"), title: "no link" }]);
  collectionStore.stampSizes([{ link: link("bbb"), size: 4_096, probed: true }]);
  const cdn = stubCdn();
  try {
    const { job } = startSizeJob(null);
    await settle(job);

    assert.deepEqual(cdn.asked, ["aaa"], "only the clip that still owed a size was probed");
    assert.equal(storedSize("bbb"), 4_096, "and the settled clip kept the size it had");
    assert.equal(snapshotPayload(findJob(job.id)).total, 1);
  } finally {
    cdn.restore();
  }
});

test("a second caller joins the running pass instead of paying for the same clips twice", async () => {
  reset();
  seed(["aaa", "bbb"]);
  const cdn = stubCdn(() => 2_048, { delay: () => 10 });
  try {
    const first = startSizeJob(null);
    const joiner = startSizeJob([link("bbb"), link("ccc")]);

    assert.equal(joiner.joined, true, "so the page knows the pass isn't its own to cancel");
    assert.equal(joiner.job.id, first.job.id, "one pass at a time");

    await settle(first.job);
    assert.equal(
      cdn.asked.filter((id) => id === "bbb").length,
      1,
      "the clip both callers named was probed once",
    );
  } finally {
    cdn.restore();
  }
});

test("a clip whose link landed after the pass started is still measured", async () => {
  reset();
  seed(["aaa"]);
  // `bbb`'s link arrives while the pass is working, so it isn't in the queue the pass built when it
  // started. Re-asking the grid for what it owes is what catches those up.
  const cdn = stubCdn(() => 2_048, { delay: () => 10 });
  try {
    const { job } = startSizeJob(null);
    seed(["bbb"]);
    const joined = startSizeJob(null);
    assert.equal(joined.added, 1, "the late clip was queued on the running pass");

    await settle(job);
    assert.equal(storedSize("bbb"), 2_048, "and it was measured");
  } finally {
    cdn.restore();
  }
});

test("a clip the grid has forgotten is not probed and not settled", async () => {
  reset();
  seed(["aaa"]);
  const cdn = stubCdn();
  try {
    const { job } = startSizeJob(null);
    collectionStore.removeClips([link("aaa")]);
    const joined = startSizeJob([link("aaa")]);
    assert.equal(joined.added, 0, "a clip the grid no longer holds isn't queued");

    await settle(job);
    assert.equal(collectionStore.get().length, 0, "and nothing was written back for it");
  } finally {
    cdn.restore();
  }
});

test("a cancelled pass keeps the sizes it had measured and settles nothing it cancelled", async () => {
  reset();
  // Wide enough, and slow enough, that the cancel lands with most of the grid still queued: 32 probes
  // go out at a time, so a handful of clips would all be in flight before a case could stop anything.
  seed(Array.from({ length: 200 }, (_, i) => `c${i}`));
  const cdn = stubCdn(() => 2_048, { delay: () => 10 });
  try {
    const { job } = startSizeJob(null);
    while (collectionStore.get().filter((card) => card.probed).length === 0) {
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    cancelSizeJob(job.id);

    assert.equal(findJob(job.id).state, "cancelled");
    assert.equal(runningJob(), null);

    // Probes already in flight when the cancel landed are paid for either way, so their sizes are still
    // stored. What must not happen is a cancelled probe being recorded as "asked, and there's no
    // answer" — that would settle the clip for good and the next pass would skip it forever.
    while (cdn.busy() > 0) await new Promise((resolve) => setTimeout(resolve, 2));
    await settle(job);

    const settled = collectionStore.get().filter((card) => card.probed);
    assert.ok(settled.length > 0, "the sizes already measured are on the grid");
    assert.ok(settled.length < 200, "and the rest of the grid is still owed");
    assert.ok(
      settled.every((card) => card.size > 0),
      "every settled clip has a real size, never a cancelled zero",
    );
    assert.ok(
      snapshotPayload(findJob(job.id)).sizes.every((entry) => entry.size > 0),
      "and the same for what was reported to pages",
    );
  } finally {
    cdn.restore();
  }
});

test("`seen` makes a poll's answer only what has landed since, and a reload is handed all of it", async () => {
  reset();
  seed(["aaa", "bbb", "ccc"]);
  const cdn = stubCdn();
  try {
    const { job } = startSizeJob(null);
    await settle(job);

    const done = findJob(job.id);
    assert.equal(snapshotPayload(done).sizes.length, 3, "a page that lost its grid is handed the whole list");
    assert.equal(snapshotPayload(done, 2).sizes.length, 1, "a page that has been watching isn't");
    // A `seen` past the end is a caller that has heard more than there is; it gets nothing rather than
    // the whole list again.
    assert.equal(snapshotPayload(done, 99).sizes.length, 0);
  } finally {
    cdn.restore();
  }
});

test("a pass with nothing owed starts nothing", async () => {
  reset();
  const cdn = stubCdn();
  try {
    assert.deepEqual(startSizeJob(null), { ok: false, reason: "empty" }, "an empty grid owes nothing");
    seed(["aaa"]);
    collectionStore.stampSizes([{ link: link("aaa"), size: 1, probed: true }]);
    assert.deepEqual(startSizeJob(null), { ok: false, reason: "empty" }, "and a settled grid owes nothing");
    assert.deepEqual(startSizeJob([link("nope")]), { ok: false, reason: "empty" }, "or a clip the grid lacks");
  } finally {
    cdn.restore();
  }
});

test("a probe that never got a file leaves the clip owed, and settles nothing", async () => {
  reset();
  seed(["aaa", "bbb"]);
  // `aaa`'s signed link has expired: the CDN answers 403 with an error page a few hundred bytes long.
  const cdn = stubCdn(() => 2_048, { status: (id) => (id === "aaa" ? 403 : 206) });
  try {
    const { job } = startSizeJob(null);
    await settle(job);

    // The bug: reading 400 off the error page's content-length would have stored it as the clip's
    // size and marked the clip settled — so the collection's total is permanently short, and no later
    // pass (which might hold a fresher url) would ever ask again.
    assert.equal(storedSize("aaa"), 0, "a failed probe stores no size");
    assert.equal(
      collectionStore.get().find((card) => clipIdOf(card.link) === "aaa").probed,
      false,
      "and does not settle the clip",
    );
    assert.equal(storedSize("bbb"), 2_048, "the clip that did answer is still sized and settled");

    const answers = snapshotPayload(findJob(job.id)).sizes;
    assert.deepEqual(
      answers.find((entry) => clipIdOf(entry.link) === "aaa"),
      { link: link("aaa"), size: 0, probed: false },
      "the page is told the answer isn't final, so its card keeps saying calculating",
    );
  } finally {
    cdn.restore();
  }
});

test("a clip left owed by a failed probe is asked again by the next pass", async () => {
  reset();
  seed(["aaa"]);
  const failing = stubCdn(() => 2_048, { status: () => 500 });
  try {
    await settle(startSizeJob(null).job);
    assert.equal(collectionStore.get()[0].probed, false);
  } finally {
    failing.restore();
  }

  // A second pass, this time with a CDN that answers, is what the unsettled card is there for.
  const working = stubCdn();
  try {
    await settle(startSizeJob(null).job);
    assert.equal(storedSize("aaa"), 2_048, "the retry measured it");
  } finally {
    working.restore();
  }
});

// `shuttingDown` is a one-way module global, so every case that needs a usable size module has to run
// before this one.
test("shutdown stops a running pass, waits for it, and refuses the next one", async () => {
  reset();
  seed(Array.from({ length: 40 }, (_, i) => `s${i}`));
  const cdn = stubCdn(() => 2_048, { delay: () => 5 });
  try {
    const { job } = startSizeJob(null);
    await shutdownJobs();

    assert.equal(findJob(job.id).state, "cancelled");
    assert.equal(activeSizeJobCount(), 0, "the wait is real: the workers had come home");
    // A pass started after shutdown is refused rather than started and immediately killed.
    assert.deepEqual(startSizeJob(null), { ok: false, reason: "stopping" });
  } finally {
    cdn.restore();
  }
});
