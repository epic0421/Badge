import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Scraping a paste of clip links used to happen inside the page, which meant a tab that closed halfway
// through had paid for every lookup it had already done and got nothing to show for it. The job exists
// to fix exactly that, so these cases are about the two promises that make it worth anything: a scraped
// clip is written into the *stored* grid the moment it's known, and a second caller joins the lookup
// rather than starting a second one over the same Medal pages.
//
// The third thing worth pinning is the order. Scrapes land out of order, but where a card sits in the
// grid is decided by the order it was pasted — so a paste that arrived in whatever order Medal answered
// in would be a different paste than the one the user typed.
//
// Stamping goes to the grid singleton, which persists to DATA_DIR. Point it at a throwaway folder so a
// stamp here can't create a `data/` folder in the repo.
const STATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "badge-lookup-state-"));
process.env.DATA_DIR = STATE_DIR;

const {
  startLookupJob,
  findJob,
  runningJob,
  cancelLookupJob,
  shutdownJobs,
  snapshotPayload,
  activeLookupJobCount,
  resetLookupJobs,
} = await import("../../src/jobs/lookup-jobs.js");
const { collectionStore, MAX_CARDS } = await import("../../src/collection/store.js");
// Medal's url cache is module-global and keyed by clip id, so a clip resolved by one case would be
// handed to the next for free and never reach the stub.
const { clearUrlCache } = await import("../../src/medal/url-cache.js");

const REAL = "https://cdn.medal.tv/mediac/1QLxRlWt5E64o4.mp4?auth=exp=9999999999~hmac=abc";
const link = (id) => `https://medal.tv/clips/${id}`;
// `scrapeClip` tries the content API first and only falls back to the clip page, so an id can arrive on
// either path and a stub that matched only one would make every clip look refused.
const clipIdOf = (href) => href.match(/(?:clips|api\/content)\/([^/?#]+)/)?.[1] ?? "";

/**
 * Stubs Medal's content API, which is the first thing `scrapeClip` tries and the only thing it needs
 * when the answer is good. `answer(id)` returns a url, or `""` for a clip Medal won't give one for —
 * which sends the scrape on to the clip page, where this stub deliberately names no video.
 *
 * `delay(id)` says how long a clip takes, which is how a case makes the answers come back out of order.
 */
function stubClips(answer = () => REAL, { delay = () => 0 } = {}) {
  const original = globalThis.fetch;
  const asked = [];
  // Answers still in flight. A case that wants to know whether anything is still being scraped asks
  // this rather than sleeping and hoping.
  let inFlight = 0;

  globalThis.fetch = async (href) => {
    const id = clipIdOf(href);
    asked.push(id);
    const wait = delay(id);
    if (wait) {
      inFlight += 1;
      await new Promise((resolve) => setTimeout(resolve, wait));
      inFlight -= 1;
    }
    const result = await answer(id);
    if (!result) {
      // The API says no, so the scrape pays for the clip page too — and this stub's page names no
      // video, which is what a clip Medal genuinely refuses looks like.
      if (href.includes("/api/content/")) {
        return new Response("{}", { status: 404, headers: { "content-type": "application/json" } });
      }
      return new Response("<html><title>Medal</title></html>", { status: 200, headers: { "content-type": "text/html" } });
    }
    return new Response(
      JSON.stringify({
        contentUrl: result,
        contentTitle: `clip ${id}`,
        created: 1_700_000_000,
        poster: { displayName: "someone" },
        category: { categoryName: "game" },
        thumbnailUrl: "https://cdn.medal.tv/thumb.png",
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };

  return {
    asked,
    busy: () => inFlight,
    restore: () => (globalThis.fetch = original),
  };
}

function reset() {
  resetLookupJobs();
  collectionStore.reset();
  clearUrlCache();
}

/** Waits for a lookup's own workers to come home, so a case never hands the next one a job in flight. */
async function settle(job) {
  await job.settled;
  return findJob(job.id);
}

const storedIds = () => collectionStore.get().map((card) => clipIdOf(card.link));

test("a scraped clip is in the stored grid the moment it's known, not only in the answer", async () => {
  reset();
  const pages = stubClips();
  try {
    const { job } = startLookupJob([link("aaa"), link("bbb")]);
    await settle(job);

    // This is the whole point of the job: a tab that closed mid-paste finds these cards on its next
    // load, because the server wrote them as it learned them.
    assert.deepEqual(storedIds().sort(), ["aaa", "bbb"]);
    assert.ok(collectionStore.get().every((card) => card.url === REAL), "with the video link, so they're savable");
    assert.equal(snapshotPayload(findJob(job.id)).added, 2);
  } finally {
    pages.restore();
  }
});

test("a second caller joins the running lookup instead of paying for the same clips twice", async () => {
  reset();
  const pages = stubClips(() => REAL, { delay: () => 10 });
  try {
    const first = startLookupJob([link("aaa"), link("bbb")]);
    const joiner = startLookupJob([link("bbb"), link("ccc")]);

    assert.equal(joiner.joined, true, "so the page knows the lookup isn't its own to cancel");
    assert.equal(joiner.job.id, first.job.id, "one lookup at a time");
    assert.equal(joiner.added, 1, "only the link it hadn't already queued");

    await settle(first.job);
    assert.deepEqual(storedIds().sort(), ["aaa", "bbb", "ccc"]);
    assert.equal(
      pages.asked.filter((id) => id === "bbb").length,
      1,
      "the clip both callers named was scraped once",
    );
  } finally {
    pages.restore();
  }
});

test("a paste lands in the order it was pasted, even though the scrapes don't come back in it", async () => {
  reset();
  // The slow clips are at the front of the paste, so the later ones are answered first and have to
  // wait their turn rather than jumping onto the grid.
  const pages = stubClips(() => REAL, { delay: (id) => (id === "aaa" ? 60 : 0) });
  try {
    const { job } = startLookupJob([link("aaa"), link("bbb"), link("ccc")]);
    await settle(job);

    assert.deepEqual(
      storedIds(),
      ["aaa", "bbb", "ccc"],
      "the grid is in paste order, not in the order Medal answered",
    );
  } finally {
    pages.restore();
  }
});

test("a second run of answers joins behind the run before it rather than above it", async () => {
  reset();
  // A paste is written to the grid a run at a time, as answers become contiguous. `bbb` is held up, so
  // `aaa` lands on its own and `bbb`/`ccc` follow as a second run. Adding that second run at the top —
  // which is where a paste goes — would leave the grid reading bbb, ccc, aaa.
  const pages = stubClips(() => REAL, { delay: (id) => (id === "bbb" ? 60 : 0) });
  try {
    const { job } = startLookupJob([link("aaa"), link("bbb"), link("ccc")]);
    await settle(job);

    assert.deepEqual(
      storedIds(),
      ["aaa", "bbb", "ccc"],
      "the second run went behind the first, not above it",
    );
  } finally {
    pages.restore();
  }
});

test("a clip Medal refuses is counted, reported, and kept off the grid", async () => {
  reset();
  const pages = stubClips((id) => (id === "bad" ? "" : REAL));
  try {
    const { job } = startLookupJob([link("aaa"), link("bad")]);
    await settle(job);

    const snap = snapshotPayload(findJob(job.id));
    assert.equal(snap.added, 1);
    assert.equal(snap.failed, 1);
    assert.deepEqual(storedIds(), ["aaa"], "a clip with no url isn't a card");

    // The refusal still goes out to pages, so a watcher's counts match the job's and the page can say
    // how many of *its* links couldn't be read rather than guessing from what it didn't get.
    const refused = snap.clips.find((entry) => entry.link === link("bad"));
    assert.equal(refused.failed, true);
    assert.equal(refused.clip, undefined);
  } finally {
    pages.restore();
  }
});

test("a clip the grid already holds is reported as a duplicate, not drawn as a second card", async () => {
  reset();
  collectionStore.addClips([{ link: link("aaa"), title: "already here", url: REAL }]);
  const pages = stubClips();
  try {
    const { job } = startLookupJob([link("aaa"), link("bbb")]);
    await settle(job);

    const snap = snapshotPayload(findJob(job.id));
    assert.equal(snap.added, 1, "only the genuinely new clip counts as added");
    // The stored card stays exactly where it was and keeps what it held; the new one lands above it,
    // where a paste goes.
    assert.deepEqual(storedIds(), ["bbb", "aaa"], "and the grid still holds one card for the clip");
    assert.equal(collectionStore.get().find((card) => card.link === link("aaa")).title, "already here");

    const dup = snap.clips.find((entry) => entry.link === link("aaa"));
    assert.equal(dup.duplicate, true, "so the page doesn't draw a second tile for a clip it's drawing");
    assert.equal(dup.clip, undefined);
  } finally {
    pages.restore();
  }
});

test("clips the grid's cap won't hold are reported as dropped, not quietly truncated", async () => {
  reset();
  const pages = stubClips();
  try {
    // Fill the grid directly rather than by pasting: the cap is what's under test, not the scrape, and
    // 5 000 stub scrapes to get there would cost more than the case is worth.
    collectionStore.addClips(
      Array.from({ length: MAX_CARDS - 1 }, (_, i) => ({ link: link(`held${i}`), title: "held" })),
    );
    const { job } = startLookupJob([link("new1"), link("new2"), link("new3")]);
    await settle(job);

    const snap = snapshotPayload(findJob(job.id));
    assert.equal(snap.added, 1, "the grid kept the one card it had room for");
    assert.equal(snap.dropped, 2, "and said so about the two it didn't");
    assert.equal(collectionStore.get().length, MAX_CARDS);
  } finally {
    pages.restore();
  }
});

test("`seen` makes a poll's answer only what has landed since, and a reload is handed all of it", async () => {
  reset();
  const pages = stubClips();
  try {
    const { job } = startLookupJob([link("aaa"), link("bbb"), link("ccc")]);
    await settle(job);

    const done = findJob(job.id);
    assert.equal(snapshotPayload(done).clips.length, 3, "a page that lost its grid is handed the whole list");
    assert.equal(snapshotPayload(done, 2).clips.length, 1, "a page that has been watching isn't");
    // A `seen` past the end is a caller that has heard more than there is; it gets nothing rather than
    // the whole list again.
    assert.equal(snapshotPayload(done, 99).clips.length, 0);
  } finally {
    pages.restore();
  }
});

test("a cancelled lookup keeps the clips it had already scraped and buys no more", async () => {
  reset();
  const pages = stubClips(() => REAL, { delay: () => 5 });
  try {
    const { job } = startLookupJob(Array.from({ length: 200 }, (_, i) => link(`c${i}`)));
    // Let a few land, then stop it.
    while (collectionStore.get().length === 0) await new Promise((resolve) => setTimeout(resolve, 2));
    cancelLookupJob(job.id);

    assert.equal(findJob(job.id).state, "cancelled");
    assert.equal(runningJob(), null);

    // The scrapes already in flight when the cancel landed are paid for either way, so their clips are
    // still stored — that's the cooperative part of the cancel. What matters is that nothing *starts*.
    while (pages.busy() > 0) await new Promise((resolve) => setTimeout(resolve, 2));
    await settle(job);

    const kept = collectionStore.get().length;
    assert.ok(kept > 0, "the clips already paid for are on the grid");
    assert.ok(pages.asked.length < 200, "and the rest of the paste was never asked about");
    assert.equal(pages.asked.length, kept, "every scrape that ran is on the grid, and nothing else is");

    const asked = pages.asked.length;
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(pages.asked.length, asked, "and no scrape started after the cancel");
  } finally {
    pages.restore();
  }
});

test("a lookup that runs into its link limit stops and says so", async () => {
  // A lookup that gave up at its cap still has links it never asked about. Reporting only the failures
  // reads as "these are the bad ones" when the truth is "there are more, and I stopped looking".
  reset();
  // Every clip answers "no", which is the cheapest scrape there is (the API 404s and the page names no
  // video) — the cap is what's under test here, not the scrape, and 5 000 good scrapes would cost the
  // whole suite several seconds.
  const pages = stubClips(() => "");
  try {
    const links = Array.from({ length: MAX_CARDS + 5 }, (_, i) => link(`cap${i}`));
    const { job } = startLookupJob(links);
    await settle(job);

    const snap = snapshotPayload(findJob(job.id));
    assert.equal(snap.stopped, "count", "the reason is in the snapshot, not only in the log");
    assert.equal(snap.done, MAX_CARDS, "it answered up to the limit and no further");
    assert.ok(snap.done < links.length, "and it did not work through the whole list");
  } finally {
    pages.restore();
  }
});

test("a lookup that simply finished has no limit to report", async () => {
  reset();
  const pages = stubClips();
  try {
    const { job } = startLookupJob([link("aaa")]);
    await settle(job);
    assert.equal(snapshotPayload(findJob(job.id)).stopped, undefined, "absent, not empty: nothing was stopped");
  } finally {
    pages.restore();
  }
});

// `shuttingDown` is a one-way module global, so every case that needs a usable lookup module has to run
// before this one.
test("shutdown stops a running lookup, waits for it, and refuses the next one", async () => {
  reset();
  const pages = stubClips(() => REAL, { delay: () => 5 });
  try {
    const { job } = startLookupJob(Array.from({ length: 200 }, (_, i) => link(`s${i}`)));
    await shutdownJobs();

    assert.equal(findJob(job.id).state, "cancelled");
    assert.equal(activeLookupJobCount(), 0, "the wait is real: the workers had come home");
    // A lookup started after shutdown is refused rather than started and immediately killed.
    assert.deepEqual(startLookupJob([link("late")]), { ok: false, reason: "stopping" });
  } finally {
    pages.restore();
  }
});
