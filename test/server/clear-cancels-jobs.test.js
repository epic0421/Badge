import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

// "Clear collection" has to stop the jobs that were working for the grid the user just emptied, and
// it has to be the *server* that does it — a page only ever cancels a job it owns (see `ownsJob` in
// public/js/lib/job-claim.js), and the tab that started one may be closed, or may be a second tab that
// never sees the clear.
//
// The link walk has its own file (clear-cancels-links.test.js); this one covers the two jobs item 3
// added, which are the ones a user can now leave running by closing the tab: a pasted-link lookup,
// still buying Medal pages, and a size pass, still probing the CDN. Both write into the stored grid,
// so a job left running after a clear would put deleted clips back on it.
//
// The real singleton store is used, because the jobs stamp into it and the clear empties it, and the
// interesting fact is that both happened to the same grid.
const STATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "badge-clear-jobs-"));
process.env.DATA_DIR = STATE_DIR;

const { handleCollection } = await import("../../src/routes/collection.js");
const { startLookupJob, findJob, resetLookupJobs, activeLookupJobCount } = await import("../../src/jobs/lookup-jobs.js");
const { startSizeJob, findJob: findSizeJob, resetSizeJobs, activeSizeJobCount } = await import("../../src/jobs/size-jobs.js");
const { collectionStore } = await import("../../src/collection/store.js");
const { clearUrlCache } = await import("../../src/medal/url-cache.js");

const REAL = "https://cdn.medal.tv/mediac/abc.mp4?auth=exp=9999999999~hmac=abc";
const link = (id) => `https://medal.tv/clips/${id}`;
const url = (id) => `https://cdn.medal.tv/mediac/${id}.mp4?auth=exp=9999999999~hmac=abc`;

/**
 * A server whose only real route is `/collection`, as server.js wires it.
 */
async function startServer() {
  const server = http.createServer((request, response) => {
    const url = new URL(request.url, "http://localhost");
    if (url.pathname !== "/collection") {
      response.writeHead(404).end();
      return;
    }
    void handleCollection(request, response);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

  const port = server.address().port;
  const call = async (method) => {
    const response = await new Promise((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port, method, path: "/collection", headers: { host: `127.0.0.1:${port}` } }, resolve);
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

/**
 * A stub that answers Medal's content API and the CDN's range request, and only advances when the case
 * says so, so a case can ask what a *running* job did when the grid was emptied under it — an instant
 * stub would have finished before the DELETE arrived.
 */
function gatedNetwork() {
  const original = globalThis.fetch;
  let permits = 0;
  let openAll = false;
  let answered = 0;
  let counting = false;
  let startedAfter = 0;

  // A permit is spent by exactly one fetch: the check and the decrement sit in the same synchronous
  // block, so a worker that wakes from its timer re-tests the count rather than barging past it.
  globalThis.fetch = async (href) => {
    if (counting) startedAfter += 1;
    while (permits <= 0 && !openAll) await new Promise((resolve) => setTimeout(resolve, 2));
    if (!openAll) permits -= 1;
    answered += 1;
    if (href.includes("/api/content/")) {
      return new Response(
        JSON.stringify({ contentUrl: REAL, contentTitle: "clip", created: 1_700_000_000 }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response(new Uint8Array(1), { status: 206, headers: { "content-range": "bytes 0-0/2048", "content-length": "1" } });
  };

  return {
    answered: () => answered,
    next: () => (permits += 1),
    release: () => (openAll = true),
    countFromNow: () => (counting = true),
    boughtSince: () => startedAfter,
    restore: () => {
      openAll = true;
      globalThis.fetch = original;
    },
  };
}

async function advance(network) {
  network.next();
  for (let i = 0; i < 50 && network.answered() === 0; i++) await new Promise((resolve) => setTimeout(resolve, 2));
}

test("clearing the collection stops a running clip lookup", async () => {
  const server = await startServer();
  const network = gatedNetwork();
  resetLookupJobs();
  resetSizeJobs();
  collectionStore.reset();
  clearUrlCache();

  try {
    // More links than the lookup has workers, so some are still queued when the clear lands — those
    // are the ones a broken cancel would go on to buy Medal pages for.
    const ids = Array.from({ length: 30 }, (_, i) => `c${i}`);
    const { job } = startLookupJob(ids.map((id) => link(id)));
    await advance(network);
    assert.equal(activeLookupJobCount(), 1, "the lookup is running before the clear");

    const cleared = await server.call("DELETE");
    assert.equal(cleared.status, 200);
    assert.deepEqual(cleared.json, { clips: [] });

    assert.equal(findJob(job.id).state, "cancelled", "the lookup was stopped, not left to notice");
    assert.equal(activeLookupJobCount(), 0);

    // Whatever was inside a fetch when the clear landed is allowed to finish; nothing after it starts.
    network.countFromNow();
    network.release();
    for (let i = 0; i < 100 && network.answered() < 12; i++) await new Promise((resolve) => setTimeout(resolve, 2));
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(network.boughtSince(), 0, "no Medal page is bought for a clip the user has deleted");
    assert.ok(network.answered() < ids.length, "the lookup did not work through the rest of the paste");
  } finally {
    network.restore();
    await server.close();
  }
});

test("clearing the collection stops a running size pass", async () => {
  const server = await startServer();
  const network = gatedNetwork();
  resetLookupJobs();
  resetSizeJobs();
  collectionStore.reset();
  clearUrlCache();

  try {
    const ids = Array.from({ length: 60 }, (_, i) => `c${i}`);
    collectionStore.addClips(ids.map((id) => ({ link: link(id), title: "t", url: url(id) })));
    const { job } = startSizeJob(null);
    await advance(network);
    assert.equal(activeSizeJobCount(), 1, "the pass is running before the clear");

    const cleared = await server.call("DELETE");
    assert.equal(cleared.status, 200);
    assert.deepEqual(cleared.json, { clips: [] });

    assert.equal(findSizeJob(job.id).state, "cancelled", "the pass was stopped, not left to notice");
    assert.equal(activeSizeJobCount(), 0);

    network.countFromNow();
    network.release();
    for (let i = 0; i < 100 && network.answered() < 12; i++) await new Promise((resolve) => setTimeout(resolve, 2));
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(network.boughtSince(), 0, "no CDN probe is made for a clip the user has deleted");
    assert.ok(network.answered() < ids.length, "the pass did not work through the rest of the grid");
  } finally {
    network.restore();
    await server.close();
  }
});

test("a clear with no lookup or pass running is still just an empty grid", async () => {
  const server = await startServer();
  resetLookupJobs();
  resetSizeJobs();
  collectionStore.reset();
  collectionStore.addClips([{ link: link("a"), title: "t", url: url("a") }]);
  try {
    const cleared = await server.call("DELETE");
    assert.equal(cleared.status, 200);
    assert.deepEqual(cleared.json, { clips: [] });
    assert.equal(activeLookupJobCount(), 0);
    assert.equal(activeSizeJobCount(), 0);
  } finally {
    await server.close();
  }
});

test("a lookup or pass started after the clear is untouched", async () => {
  // The clear stops the jobs that were working for the grid that has gone. It must not become a switch
  // that quietly disables pastes and sizing for the rest of the session.
  const server = await startServer();
  const network = gatedNetwork();
  resetLookupJobs();
  resetSizeJobs();
  collectionStore.reset();
  clearUrlCache();
  try {
    await server.call("DELETE");
    collectionStore.addClips([{ link: link("c"), title: "t", url: url("c") }]);

    const lookup = startLookupJob([link("c"), link("d")]);
    const sizes = startSizeJob(null);
    assert.equal(findJob(lookup.job.id).state, "running");
    assert.equal(findSizeJob(sizes.job.id).state, "running");
    await advance(network);
    assert.equal(findJob(lookup.job.id).state, "running", "a fresh lookup runs normally after a clear");
    assert.equal(findSizeJob(sizes.job.id).state, "running", "and so does a fresh pass");
  } finally {
    network.restore();
    await server.close();
  }
});
