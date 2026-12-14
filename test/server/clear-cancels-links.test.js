import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

// "Clear queue" has to stop a running link walk, and it has to be the *server* that does it.
//
// A page only ever cancels a walk it owns (see `ownsJob` in public/js/lib/job-claim.js), and the tab
// that started one may be closed, or may be a second tab that never sees the clear. So the walk that
// keeps buying clip pages for clips the user has just deleted is exactly the one no page can stop —
// which is what these cases pin down.
//
// The two modules are wired together here rather than tested apart for the same reason: the route
// calls `cancelRunningJobs` from the job module, and a test that stubs one side can't see the other
// fail to move. The real singleton store is used, because the walk stamps into it and the clear
// empties it, and the interesting fact is that both happened to the same grid.
//
// The walk stamps the grid singleton, which persists to DATA_DIR — point it at a throwaway folder.
const STATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "badge-clear-links-"));
process.env.DATA_DIR = STATE_DIR;

const { handleQueue } = await import("../../src/routes/queue.js");
const { startLinkJob, findJob, runningJob, resetLinkJobs, activeLinkJobCount } = await import("../../src/jobs/link-jobs.js");
const { queueStore } = await import("../../src/queue/store.js");
const { clearUrlCache } = await import("../../src/medal/url-cache.js");

const REAL = "https://cdn.medal.tv/mediac/abc.mp4?auth=exp=9999999999~hmac=abc";
const link = (id) => `https://medal.tv/clips/${id}`;
const cards = (...ids) => ids.map((id) => ({ link: link(id), title: "t", selected: true }));

const page = () =>
  new Response(
    `<script type="application/ld+json">${JSON.stringify({ "@type": "VideoObject", contentUrl: REAL })}</script>`,
    { status: 200, headers: { "content-type": "text/html" } },
  );

/**
 * A walk that only advances when the case says so, so a case can ask what a *running* walk did when
 * the grid was emptied under it — an instant stub would have finished before the DELETE arrived.
 */
function gatedPages() {
  const original = globalThis.fetch;
  let permits = 0;
  let openAll = false;
  let answered = 0;
  /** Set by a case to ask "did anything start a page after this moment?" */
  let counting = false;
  let startedAfter = 0;

  // A permit is spent by exactly one fetch: the check and the decrement sit in the same synchronous
  // block, so a worker that wakes from its timer re-tests the count rather than barging past it. A
  // plain "is anything open?" flag would let every parked worker go at once and the walk would be
  // over on the first `next()`.
  globalThis.fetch = async () => {
    if (counting) startedAfter += 1;
    while (permits <= 0 && !openAll) await new Promise((resolve) => setTimeout(resolve, 2));
    if (!openAll) permits -= 1;
    answered += 1;
    return page();
  };

  return {
    answered: () => answered,
    next: () => (permits += 1),
    release: () => (openAll = true),
    /**
     * Starts counting pages bought from now on.
     *
     * The workers parked inside a page fetch when the clear lands are allowed to finish — that page
     * is already paid for, and cancellation is cooperative (see `cancelJob`). What must never happen
     * is a *new* page being bought for a clip that's no longer on the grid, and this is what tells
     * the two apart.
     */
    countFromNow: () => (counting = true),
    boughtSince: () => startedAfter,
    // Releasing on the way out matters: a walk still parked on the gate keeps its workers spinning on
    // a timer forever, and the process never exits.
    restore: () => {
      openAll = true;
      globalThis.fetch = original;
    },
  };
}

/** A server whose only real route is /queue, as server.js wires it. */
async function startServer() {
  const server = http.createServer((request, response) => {
    const url = new URL(request.url, "http://localhost");
    if (url.pathname !== "/queue") {
      response.writeHead(404).end();
      return;
    }
    void handleQueue(request, response);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

  const port = server.address().port;
  const call = async (method) => {
    const response = await new Promise((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port, method, path: "/queue", headers: { host: `127.0.0.1:${port}` } }, resolve);
      req.on("error", reject);
      req.end();
    });
    const text = await new Promise((resolve) => {
      let acc = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => (acc += chunk));
      response.on("end", () => resolve(acc));
    });
    return { status: response.statusCode, json: JSON.parse(text) };
  };

  return { call, close: () => new Promise((resolve) => server.close(resolve)) };
}

function reset(...ids) {
  resetLinkJobs();
  queueStore.reset();
  clearUrlCache();
  queueStore.addClips(cards(...ids));
}

/** Lets the walk answer one clip, so it is demonstrably mid-flight rather than already over. */
async function advance(pages) {
  pages.next();
  for (let i = 0; i < 50 && pages.answered() === 0; i++) await new Promise((resolve) => setTimeout(resolve, 2));
}

/**
 * Waits for each walk a case started to be done with, not merely stopped.
 *
 * Cancellation is cooperative, so the workers a clear caught inside a page fetch keep going
 * afterwards — and what they learn still goes into the module-level url cache and the stored grid.
 * That's correct in production (the clip page is paid for either way, and a later walk reusing the
 * url is the whole point of the cache), but it means a case that returns while its workers are still
 * running hands the next case answers for clips that case never queued. The next walk then finds
 * them resolved and finishes without buying a page, so a case asserting a walk is mid-flight sees it
 * already over: this file failing on a loaded runner and passing on an idle one.
 *
 * `settled` is the same promise the shutdown path waits on, so awaiting it is the real "finished
 * draining" — `activeLinkJobCount()` can't answer the question, because a cancelled walk has already
 * left the running state it counts.
 */
async function settle(...jobs) {
  await Promise.all(jobs.filter(Boolean).map((job) => job.settled));
}

test("clearing the queue stops a running walk", async () => {
  const server = await startServer();
  const pages = gatedPages();
  // More clips than the walk has workers, so some are still queued when the clear lands — those are
  // the ones a broken cancel would go on to buy pages for.
  const ids = Array.from({ length: 30 }, (_, i) => `c${i}`);
  reset(...ids);

  try {
    const { job } = startLinkJob(ids.map((id) => link(id)));
    await advance(pages);
    assert.ok(runningJob(), "the walk is running before the clear");

    const cleared = await server.call("DELETE");
    assert.equal(cleared.status, 200);
    assert.deepEqual(cleared.json, { clips: [], done: [] });

    assert.equal(findJob(job.id).state, "cancelled", "the walk was stopped, not left to notice");
    assert.equal(runningJob(), null);
    assert.equal(activeLinkJobCount(), 0);

    // Whatever was inside a page fetch when the clear landed is allowed to finish; nothing after it
    // is started.
    pages.countFromNow();
    pages.release();
    for (let i = 0; i < 100 && pages.answered() < 12; i++) await new Promise((resolve) => setTimeout(resolve, 2));
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(pages.boughtSince(), 0, "no clip page is bought for a clip the user has deleted");
    assert.ok(pages.answered() < ids.length, "the walk did not work through the rest of the list");
    await settle(job);
  } finally {
    pages.restore();
    await server.close();
  }
});

test("a walk this tab only joined is stopped too, which is the case no page can handle", async () => {
  // The page's own Cancel button refuses to stop a walk it didn't start — correctly, since it isn't
  // its walk to stop. That's precisely why the clear can't be left to the tabs: the walk a second tab
  // joined, or one whose starting tab has closed, has nobody left who is allowed to stop it.
  const server = await startServer();
  const pages = gatedPages();
  reset("a", "b", "c", "d", "e");

  try {
    const first = startLinkJob([link("a"), link("b")]);
    const joiner = startLinkJob([link("c"), link("d"), link("e")]);
    assert.equal(joiner.joined, true, "the second caller joined rather than starting a second walk");
    assert.equal(joiner.job.id, first.job.id);

    await advance(pages);
    await server.call("DELETE");

    assert.equal(findJob(first.job.id).state, "cancelled");
    assert.equal(runningJob(), null, "the joined walk is gone even though no page owns it");

    // Let the cancelled walk finish draining before the file moves on. Its clips are `c`, `d` and
    // `e`, and the cases below queue `c` and `d` again: a worker that stamps its url after the next
    // case has reset the grid hands that case links it never paid for.
    pages.release();
    await settle(first.job);
  } finally {
    pages.restore();
    await server.close();
  }
});

test("a clear with no walk running is still just an empty queue", async () => {
  const server = await startServer();
  reset("a");
  try {
    const cleared = await server.call("DELETE");
    assert.equal(cleared.status, 200);
    assert.deepEqual(cleared.json, { clips: [], done: [] });
    assert.equal(runningJob(), null);
  } finally {
    await server.close();
  }
});

test("a walk started after the clear is untouched", async () => {
  // The clear stops the walks that were working for the grid that has gone. It must not become a
  // switch that quietly disables link lookups for the rest of the session.
  const server = await startServer();
  const pages = gatedPages();
  reset("a", "b");
  let thisJob = null;
  try {
    await server.call("DELETE");
    queueStore.addClips(cards("c", "d"));

    const { job } = startLinkJob([link("c"), link("d")]);
    assert.equal(findJob(job.id).state, "running");
    await advance(pages);
    assert.equal(findJob(job.id).state, "running", "a fresh walk runs normally after a clear");
    thisJob = job;
  } finally {
    // Released by `restore`, so the walk still parked on the gate can finish rather than spinning.
    pages.restore();
    await settle(thisJob);
    await server.close();
  }
});
