import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

// "Clear queue" has to stop the fetch that was working for the grid the user just emptied, and it has
// to be the *server* that does it: the tab that started a fetch may be closed, or may be a second tab
// that never sees the clear.
//
// This is the case the four-stage page could get away with. A scrape's clips only ever reached the grid
// because a tab put them there, so a clear that left the read running emptied a grid the read wasn't
// writing into. The fetch writes into the grid itself, so a clear that misses it is a queue that refills
// itself: the tiles go away, and the next `GET /queue` — a reload, a second tab — hands back the clips
// the user just deleted.
//
// The real singleton store is used, because the job stamps into it and the clear empties it, and the
// interesting fact is that both happened to the same grid.
const STATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "badge-clear-add-"));
process.env.DATA_DIR = STATE_DIR;

const { handleQueue } = await import("../../src/routes/queue.js");
const { startAddJob, findJob, resetAddJobs, activeAddJobCount, snapshotPayload } = await import("../../src/jobs/add-jobs.js");
const { queueStore } = await import("../../src/queue/store.js");
const { clearUrlCache } = await import("../../src/medal/url-cache.js");

const PROFILE = "https://medal.tv/u/exampleuser";
const PAGE_SIZE = 60; // must match src/medal/profile.js
const TOTAL = 180;
const clipIdOf = (href) => href.match(/clips\/([^/?#]+)/)?.[1] ?? "";

/**
 * A server whose only real route is /queue, as server.js wires it.
 */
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

function clipRecord(i) {
  return {
    contentId: `clip-${i}`,
    poster: { displayName: "exampleuser" },
    contentTitle: `Clip ${i}`,
    category: { categoryId: 7, categoryName: "Rocket League" },
    created: Date.UTC(2024, 4, 1) - i * 60_000,
    contentUrl: `https://cdn.medal.tv/mediac/clip-${i}.mp4?auth=exp=9999999999~hmac=abc`,
    thumbnailUrl: `https://cdn.medal.tv/thumbs/clip-${i}.jpg`,
    contentShareUrl: `https://medal.tv/clips/clip-${i}`,
    requireLogin: false,
  };
}

/**
 * Stubs Medal so the read answers its first page at once and parks on the second, which is what
 * "genuinely mid-fetch" means here: the clear has to land while there is still a page to come.
 */
function fakeMedal() {
  const original = globalThis.fetch;
  let released = false;
  let releaseGate;
  const gate = new Promise((resolve) => (releaseGate = resolve));

  const parked = (signal) => {
    if (signal?.aborted) return Promise.reject(new Error("aborted"));
    if (released) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const onAbort = () => reject(new Error("aborted"));
      signal?.addEventListener("abort", onAbort, { once: true });
      gate.then(() => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      });
    });
  };

  globalThis.fetch = async (href, options = {}) => {
    const target = new URL(href);
    if (target.host === "cdn.medal.tv") {
      return new Response(new Uint8Array(1), { status: 206, headers: { "content-range": "bytes 0-0/2048", "content-length": "1" } });
    }
    if (target.pathname.startsWith("/u/")) return new Response('<html>{"profileId":"100000"}</html>', { status: 200 });
    if (target.pathname === "/api/users") return json({ auth: { userId: "999", key: "guest-key" } });
    if (target.pathname === "/api/content") {
      const offset = Number(target.searchParams.get("offset"));
      if (offset >= PAGE_SIZE) await parked(options?.signal);
      const page = [];
      for (let i = offset; i < Math.min(offset + PAGE_SIZE, TOTAL); i++) page.push(clipRecord(i));
      return json(page);
    }
    return new Response("nope", { status: 404 });
  };

  return {
    restore: () => {
      released = true;
      releaseGate();
      globalThis.fetch = original;
    },
  };
}

const json = (value) => new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });

function reset() {
  resetAddJobs();
  queueStore.reset();
  clearUrlCache();
}

async function waitFor(condition, label) {
  for (let attempt = 0; attempt < 500; attempt++) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw new Error(`never got ${label}`);
}

test("clearing the queue stops a running fetch, and the clips stay gone", async () => {
  reset();
  const medal = fakeMedal();
  const server = await startServer();
  try {
    const { job } = startAddJob([PROFILE]);
    await waitFor(() => queueStore.get().length === PAGE_SIZE, "the first page to land");
    assert.equal(activeAddJobCount(), 1, "and the fetch is still running");

    const cleared = await server.call("DELETE");
    assert.equal(cleared.status, 200);
    assert.deepEqual(cleared.json.clips, [], "the clear empties the grid");
    assert.equal(activeAddJobCount(), 0, "and stops the fetch that was filling it");

    // The parked page comes back after the clear. This is the whole point of the case: a fetch that
    // carries on writing into an emptied grid is a queue that refills itself.
    await job.settled;
    await waitFor(() => activeAddJobCount() === 0, "the fetch to come home");
    assert.equal(queueStore.get().length, 0, "the late page wrote nothing into the empty grid");

    // Which is what a reload or a second tab asks, so it's the answer that has to stay empty.
    const back = await server.call("GET");
    assert.deepEqual(back.json.clips, [], "a re-read after the clear is still an empty queue");
  } finally {
    medal.restore();
    await server.close();
    reset();
  }
});

test("a clear just after a fetch finishes still empties its snapshot", async () => {
  reset();
  const medal = fakeMedal();
  const server = await startServer();
  try {
    const { job } = startAddJob([PROFILE]);
    await waitFor(() => queueStore.get().length === PAGE_SIZE, "the first page to land");
    medal.restore();
    await job.settled;
    assert.equal(queueStore.get().length, TOTAL, "the whole profile landed before the clear");

    await server.call("DELETE");
    assert.equal(queueStore.get().length, 0);

    // A finished job is still the one a tab that never saw the clear is polling. Its snapshot is what
    // that tab draws its grid from, so the clips have to be gone from there too.
    const snap = snapshotPayload(findJob(job.id));
    assert.equal(snap.running, false, "the job really did finish, and still says so");
    assert.deepEqual(snap.events, [], "but no card for any clip the job had read");
    assert.equal(snap.added, 0, "and no count claiming it added something");
  } finally {
    medal.restore();
    await server.close();
    reset();
  }
});

test("a fetch started after the clear is untouched", async () => {
  reset();
  const medal = fakeMedal();
  const server = await startServer();
  try {
    await server.call("DELETE");

    const { job } = startAddJob([PROFILE]);
    await waitFor(() => queueStore.get().length === PAGE_SIZE, "the first page to land");
    assert.equal(activeAddJobCount(), 1, "a clear that happened before a fetch doesn't stop it");

    // Drain it so this case doesn't hand the next one a running job.
    medal.restore();
    await job.settled;
  } finally {
    medal.restore();
    await server.close();
    reset();
  }
});

test("clearing with no fetch running is still just an empty queue", async () => {
  reset();
  const server = await startServer();
  try {
    queueStore.addClips([{ link: "https://medal.tv/clips/aaa", title: "clip", url: "https://cdn.medal.tv/a.mp4?auth=exp=9999999999~hmac=abc" }]);
    const cleared = await server.call("DELETE");
    assert.equal(cleared.status, 200);
    assert.deepEqual(cleared.json.clips, []);
    assert.equal(activeAddJobCount(), 0);
  } finally {
    await server.close();
    reset();
  }
});
