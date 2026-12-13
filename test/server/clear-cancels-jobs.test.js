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
  const call = async (method, body) => {
    const payload = body === undefined ? null : JSON.stringify(body);
    const response = await new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port,
          method,
          path: "/collection",
          headers: {
            host: `127.0.0.1:${port}`,
            ...(payload ? { "content-type": "application/json", "content-length": String(Buffer.byteLength(payload)) } : {}),
          },
        },
        resolve,
      );
      req.on("error", reject);
      req.end(payload);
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
    assert.deepEqual(cleared.json, { clips: [], done: [] });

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
    assert.deepEqual(cleared.json, { clips: [], done: [] });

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

test("clearing the record leaves a running lookup and size pass alone", async () => {
  // The DELETE above has to stop the jobs because the queue they write into has just gone. "Clear done
  // list" doesn't touch the queue, so those jobs still hold every card they're working on — stopping
  // them would throw away Medal pages and CDN probes that were already paid for.
  const server = await startServer();
  const network = gatedNetwork();
  resetLookupJobs();
  resetSizeJobs();
  collectionStore.reset();
  clearUrlCache();

  try {
    const ids = Array.from({ length: 30 }, (_, i) => `c${i}`);
    const { job: lookup } = startLookupJob(ids.map((id) => link(id)));
    await advance(network);
    collectionStore.addClips(ids.map((id) => ({ link: link(id), title: "t", url: url(id) })));
    const { job: sizing } = startSizeJob(null);
    await advance(network);
    assert.equal(activeLookupJobCount(), 1);
    assert.equal(activeSizeJobCount(), 1);

    const cleared = await server.call("POST", { op: "clearDone" });
    assert.equal(cleared.status, 200);
    assert.deepEqual(cleared.json.done, []);

    assert.equal(findJob(lookup.id).state, "running", "the lookup is still the queue's business");
    assert.equal(findSizeJob(sizing.id).state, "running", "…and so is the pass");
    assert.equal(activeLookupJobCount(), 1);
    assert.equal(activeSizeJobCount(), 1);
  } finally {
    network.restore();
    await server.close();
  }
});

test("a clear with no lookup or pass running is still just an empty queue", async () => {
  const server = await startServer();
  resetLookupJobs();
  resetSizeJobs();
  collectionStore.reset();
  collectionStore.addClips([{ link: link("a"), title: "t", url: url("a") }]);
  try {
    const cleared = await server.call("DELETE");
    assert.equal(cleared.status, 200);
    assert.deepEqual(cleared.json, { clips: [], done: [] });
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
    // This case is the only one that leaves a job *running* on purpose — the others are all cancelled
    // by the clear — so it's the only one that has to wait for its own jobs to land. `restore()` opens
    // the gate, and without the settle the lookup's last scrape resolves into whichever store the
    // *next* case has just emptied, which shows up as that case's grid coming back with a clip nobody
    // asked for.
    network.restore();
    await settle();
    await server.close();
  }
});

// ---------------------------------------------------------------------------
// A lookup is the one job that *inserts* into the grid, so cancelling it is not enough: an answer
// that arrives after the clear would put a clip the user has just deleted back on the empty grid.
// The walk and the size pass only stamp cards that are already there, so they can't do this.
// ---------------------------------------------------------------------------

const { snapshotPayload, cancelLookupJob } = await import("../../src/jobs/lookup-jobs.js");

/**
 * A fetch stub that parks every call until the case releases it by clip id, so a case can hold a
 * lookup's scrapes open across a clear — a permit-count gate lets a scrape finish whenever it likes,
 * which is no good for asking "what did the job do with an answer that landed *after* the grid went?".
 */
function holdableNetwork() {
  const original = globalThis.fetch;
  const parked = new Map();
  let answered = 0;

  globalThis.fetch = async (href) => {
    const id = decodeURIComponent(String(href).split("/").pop());
    await new Promise((resolve) => parked.set(id, resolve));
    parked.delete(id);
    answered += 1;
    return new Response(
      JSON.stringify({ contentUrl: url(id), contentTitle: "clip", created: 1_700_000_000 }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };

  return {
    answered: () => answered,
    parked: () => [...parked.keys()],
    release: (id) => parked.get(id)?.(),
    releaseAll: () => {
      for (const resolve of [...parked.values()]) resolve();
    },
    restore: () => {
      globalThis.fetch = original;
    },
  };
}

/** Lets every microtask the released scrapes still owe run, including the job's own drain. */
async function settle(rounds = 12) {
  for (let i = 0; i < rounds; i++) await new Promise((resolve) => setTimeout(resolve, 1));
}

function freshLookupState() {
  resetLookupJobs();
  resetSizeJobs();
  collectionStore.reset();
  clearUrlCache();
}

test("a clear with scrapes in flight does not put the deleted clips back", async () => {
  const server = await startServer();
  const network = holdableNetwork();
  freshLookupState();

  try {
    const { job } = startLookupJob([link("c0"), link("c1"), link("c2")]);
    // The workers park inside `fetch` before `startLookupJob` even returns, so all three are in
    // flight by the time the clear is issued.
    assert.deepEqual(network.parked().sort(), ["c0", "c1", "c2"], "all three scrapes are in flight");

    const cleared = await server.call("DELETE");
    assert.equal(cleared.status, 200);

    network.releaseAll();
    await settle();

    assert.deepEqual(collectionStore.get(), [], "no scraped clip is added back to the emptied grid");
    const snap = snapshotPayload(findJob(job.id));
    assert.equal(snap.added, 0, "the job does not claim it added anything");
    assert.deepEqual(snap.clips, [], "and it echoes nothing back for a page to draw");
    assert.equal(findJob(job.id).buffer.size, 0, "the reorder buffer is emptied, not left to drain later");
  } finally {
    network.releaseAll();
    network.restore();
    await server.close();
  }
});

test("a clear drops answers already sitting in the reorder buffer", async () => {
  const server = await startServer();
  const network = holdableNetwork();
  freshLookupState();

  try {
    const { job } = startLookupJob([link("c0"), link("c1"), link("c2")]);
    // Answer the *last* link first. It can't be flushed — the buffer only emits a contiguous run from
    // the head, and links 0 and 1 are still outstanding — so it sits there, paid for and unwritten.
    network.release("c2");
    await settle();
    assert.equal(findJob(job.id).buffer.size, 1, "the out-of-order answer is waiting in the buffer");
    assert.deepEqual(collectionStore.get(), [], "and nothing has been stored yet");

    const cleared = await server.call("DELETE");
    assert.equal(cleared.status, 200);

    network.release("c0");
    network.release("c1");
    await settle();

    assert.deepEqual(collectionStore.get(), [], "neither the buffered answer nor the later ones are stored");
    const snap = snapshotPayload(findJob(job.id));
    assert.equal(snap.added, 0);
    assert.deepEqual(snap.clips, []);
  } finally {
    network.releaseAll();
    network.restore();
    await server.close();
  }
});

test("a user Cancel still stores the clips a lookup has already paid for", async () => {
  // The other half of the fix. `job.discard` belongs to a clear alone: pressing Cancel says "stop
  // buying more", not "throw away what you bought", so an answer that has already arrived is still
  // worth keeping on a grid that still exists.
  const server = await startServer();
  const network = holdableNetwork();
  freshLookupState();

  try {
    const { job } = startLookupJob([link("c0"), link("c1"), link("c2")]);
    network.release("c0");
    await settle();
    assert.equal(collectionStore.get().length, 1, "the first clip is on the grid");

    assert.ok(cancelLookupJob(job.id), "the page cancels the lookup it owns");
    assert.equal(findJob(job.id).discard, false, "a Cancel does not mark the answers for the bin");

    network.release("c1");
    network.release("c2");
    await settle();

    assert.deepEqual(
      collectionStore.get().map((card) => card.link).sort(),
      [link("c0"), link("c1"), link("c2")],
      "the two scrapes already in flight are stored when they land",
    );
    assert.equal(snapshotPayload(findJob(job.id)).added, 3);
  } finally {
    network.releaseAll();
    network.restore();
    await server.close();
  }
});
