import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

// What a page is told about a size pass: the shape of the answer it polls, what a caller that arrived
// while one was running is given, and what a cancel reports. The probing itself is size-jobs.test.js;
// here the CDN answers on command so a case can ask about a pass that is genuinely still running
// rather than racing one that already finished.
//
// The pass stamps the grid singleton, which persists to DATA_DIR — point it at a throwaway folder.
const STATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "badge-sizes-route-"));
process.env.DATA_DIR = STATE_DIR;

const { handleSizes, handleSizesStatus, handleSizesCancel } = await import("../../src/routes/sizes.js");
const { resetSizeJobs } = await import("../../src/jobs/size-jobs.js");
const { collectionStore } = await import("../../src/collection/store.js");

const link = (id) => `https://medal.tv/clips/${id}`;
const url = (id) => `https://cdn.medal.tv/mediac/${id}.mp4?auth=exp=9999999999~hmac=abc`;
const clipIdOf = (href) => href.match(/clips\/([^/?#]+)/)?.[1] ?? "";

/**
 * Stubs the CDN's range request. `order`, when given, is the order the clips are answered in, and the
 * pass only advances as the case says so — which is how a case catches a pass part way through.
 */
function stubCdn({ order = null, size = 2_048 } = {}) {
  const original = globalThis.fetch;
  // How many clips from the front of `order` may be answered.
  let allow = order ? 0 : Infinity;
  let openAll = false;

  globalThis.fetch = async (href) => {
    if (order) {
      const wanted = order.indexOf(href.match(/mediac\/([^/?#]+)\.mp4/)?.[1] ?? "");
      while (!(openAll || wanted < allow)) await new Promise((resolve) => setTimeout(resolve, 2));
    }
    return new Response(new Uint8Array(1), {
      status: 206,
      headers: { "content-range": `bytes 0-0/${size}`, "content-length": "1" },
    });
  };

  return {
    next: () => (allow += 1),
    release: () => (openAll = true),
    restore: () => {
      openAll = true;
      globalThis.fetch = original;
    },
  };
}

async function startServer() {
  const server = http.createServer((request, response) => {
    const url = new URL(request.url, "http://localhost");
    const work = Promise.resolve(
      request.method === "POST"
        ? handleSizes(request, response)
        : request.method === "DELETE"
          ? handleSizesCancel(request, response, url)
          : handleSizesStatus(request, response, url),
    );
    work.catch((error) => {
      if (!response.headersSent) response.writeHead(500).end(String(error));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;

  const send = (method, path, body) =>
    new Promise((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port, method, path }, (response) => {
        let text = "";
        response.setEncoding("utf8");
        response.on("data", (chunk) => (text += chunk));
        response.on("end", () => resolve({ statusCode: response.statusCode, text }));
      });
      req.on("error", reject);
      if (body !== undefined) {
        req.setHeader("content-type", "application/json");
        req.end(body);
      } else req.end();
    });

  return {
    post: (body) => send("POST", "/sizes", JSON.stringify(body ?? {})),
    postRaw: (body) => send("POST", "/sizes", body),
    get: (job, seen) => send("GET", `/sizes${job ? `?job=${job}` : ""}${seen !== undefined ? `&seen=${seen}` : ""}`),
    del: (job) => send("DELETE", `/sizes${job ? `?job=${job}` : ""}`),
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

const body = (text) => JSON.parse(text);

/**
 * One server, a clean grid and registry, and everything closed after. The grid is seeded with `ids`,
 * each with a url, because a clip without one isn't something a pass can size.
 */
async function withSizes(ids, stub, run) {
  resetSizeJobs();
  collectionStore.reset();
  if (ids.length) {
    collectionStore.addClips(ids.map((id) => ({ link: link(id), title: `clip ${id}`, url: url(id) })));
  }
  const active = stub || stubCdn();
  const server = await startServer();
  try {
    return await run(server);
  } finally {
    active.restore();
    await server.close();
    resetSizeJobs();
  }
}

/** Polls until the pass says it has stopped, so a case never races the stub. */
async function drain(server, job) {
  for (let i = 0; i < 500; i++) {
    const snap = body((await server.get(job)).text);
    if (!snap.running) return snap;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw new Error("size pass never finished");
}

/** Polls until the pass has answered at least `n` clips. */
async function waitForDone(server, job, n) {
  for (let i = 0; i < 500; i++) {
    const snap = body((await server.get(job)).text);
    if (snap.done >= n) return snap;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw new Error(`size pass never reached ${n} answers`);
}

test("a POST answers 202 with the pass's snapshot, and polling to the end reports every size", async () => {
  await withSizes(["aaa", "bbb"], null, async (server) => {
    const post = await server.post({});
    assert.equal(post.statusCode, 202, "the pass is only queued at this point");
    const started = body(post.text);
    assert.equal(started.state, "running");
    assert.equal(started.total, 2);
    // This request started the pass, so the page may cancel it when it goes away.
    assert.equal(started.joined, false);
    assert.equal(started.added, 2);

    const snap = await drain(server, started.job);
    assert.deepEqual({ running: snap.running, total: snap.total, done: snap.done }, { running: false, total: 2, done: 2 });
    // The point of the whole exercise: the sizes are in the stored grid, not only in the answer.
    assert.deepEqual(collectionStore.get().map((card) => card.size), [2_048, 2_048]);
    assert.ok(collectionStore.get().every((card) => card.probed === true));
  });
});

test("a POST naming links narrows the pass to those clips", async () => {
  await withSizes(["aaa", "bbb"], null, async (server) => {
    const started = body((await server.post({ links: [link("bbb")] })).text);
    assert.equal(started.total, 1, "only the named clip is queued");

    const snap = await drain(server, started.job);
    assert.deepEqual(snap.sizes, [{ link: link("bbb"), size: 2_048, probed: true }]);
    const untouched = collectionStore.get().find((card) => clipIdOf(card.link) === "aaa");
    assert.equal(untouched.probed, false, "the clip that wasn't named is still owed a size");
    assert.equal(untouched.size, 0);
  });
});

test("a caller arriving while a pass runs joins it and is told so", async () => {
  const cdn = stubCdn({ order: ["aaa", "bbb"] });
  await withSizes(["aaa", "bbb"], cdn, async (server) => {
    const first = body((await server.post({ links: [link("aaa")] })).text);
    const second = body((await server.post({ links: [link("bbb")] })).text);

    assert.equal(second.job, first.job, "one pass at a time");
    assert.equal(second.joined, true, "so the page knows the pass isn't its own to cancel");
    assert.equal(second.added, 1);

    cdn.release();
    const snap = await drain(server, first.job);
    assert.equal(snap.total, 2);
    assert.equal(snap.done, 2);
  });
});

test("a GET with no job finds whichever pass is running, and says so when there isn't one", async () => {
  const cdn = stubCdn({ order: ["aaa"] });
  await withSizes(["aaa"], cdn, async (server) => {
    const idle = body((await server.get()).text);
    // An ordinary empty answer rather than a 404: a page asking "is anything running?" on boot must
    // not have to tell a quiet server apart from a broken one.
    assert.deepEqual(idle, { idle: true, running: false });

    const started = body((await server.post({})).text);
    const found = body((await server.get()).text);
    assert.equal(found.job, started.job, "a page that never saw the pass begin still finds it");
    assert.equal("joined" in found, false, "a plain GET isn't told it joined anything");

    cdn.release();
    await drain(server, started.job);
  });
});

test("a GET for an id the server doesn't know is a 404, and a malformed one is a 400", async () => {
  await withSizes([], null, async (server) => {
    assert.equal((await server.get("000000000000000000000000")).statusCode, 404);
    assert.equal((await server.get("not-a-job-id")).statusCode, 400);
  });
});

test("`?seen=` sends only the answers the caller hasn't reported", async () => {
  const cdn = stubCdn({ order: ["aaa", "bbb", "ccc"] });
  await withSizes(["aaa", "bbb", "ccc"], cdn, async (server) => {
    const started = body((await server.post({})).text);

    // Let exactly one answer land, then ask the same question two ways.
    cdn.next();
    const one = await waitForDone(server, started.job, 1);
    assert.equal(one.running, true, "the pass is still going, so its answers are still worth sending");
    assert.equal(one.done, 1);
    assert.equal(one.sizes.length, 1, "a caller that has seen nothing is handed everything");

    const rest = body((await server.get(started.job, 1)).text);
    assert.deepEqual(rest.sizes, [], "a caller caught up to the end is handed nothing");

    cdn.release();
    const snap = await drain(server, started.job);
    assert.equal(snap.done, 3);
    // The page that started the pass is still owed the answers it hasn't reported, even though the pass
    // is over — `drain` polls with no `seen`, so it gets all three; the caller that reported one gets
    // the other two.
    assert.equal(snap.sizes.length, 3);
    assert.equal(body((await server.get(started.job, 1)).text).sizes.length, 2);
    assert.equal(body((await server.get(started.job, 3)).text).sizes.length, 0);
  });
});

test("a finished pass is still addressable, and still answers with its sizes", async () => {
  await withSizes(["aaa"], null, async (server) => {
    const started = body((await server.post({})).text);
    await drain(server, started.job);

    const done = body((await server.get(started.job)).text);
    assert.equal(done.running, false);
    assert.equal(done.done, 1);
    // The page that started the pass never polled, so it's still owed the answer: its own cards don't
    // hold the size, the server's copy of the grid does.
    assert.deepEqual(done.sizes, [{ link: link("aaa"), size: 2_048, probed: true }]);
    // A caller that has reported it gets nothing more.
    assert.deepEqual(body((await server.get(started.job, 1)).text).sizes, []);
  });
});

test("a cancel names the pass it stops and reports where it got to", async () => {
  const ids = Array.from({ length: 60 }, (_, i) => `c${i}`);
  const cdn = stubCdn({ order: ids });
  await withSizes(ids, cdn, async (server) => {
    const started = body((await server.post({})).text);
    cdn.next();
    cdn.next();
    await waitForDone(server, started.job, 2);

    const cancelled = body((await server.del(started.job)).text);
    assert.deepEqual(Object.keys(cancelled).sort(), ["cancelled", "done", "job", "total"]);
    assert.equal(cancelled.cancelled, true);
    assert.equal(cancelled.total, 60);

    const snap = await drain(server, started.job);
    assert.equal(snap.running, false);
    assert.equal(snap.done, cancelled.done, "the counts a page is told match where the pass really stopped");
    assert.ok(snap.done < snap.total, "and it really did stop short of the whole grid");
  });
});

test("a cancel must name a pass", async () => {
  const cdn = stubCdn({ order: ["aaa", "bbb"] });
  await withSizes(["aaa", "bbb"], cdn, async (server) => {
    const started = body((await server.post({})).text);
    // Falling back to "whichever is running" would let a stale page stop a pass a different tab started
    // a moment ago.
    assert.equal((await server.del()).statusCode, 400);
    assert.equal((await server.del("not-a-job-id")).statusCode, 400);
    // A well-formed id the server doesn't know is a different answer from a malformed one.
    assert.equal((await server.del("000000000000000000000000")).statusCode, 404);

    cdn.release();
    await drain(server, started.job);
  });
});

test("a request with nothing usable in it is refused before anything is paid for", async () => {
  await withSizes([], null, async (server) => {
    assert.equal((await server.postRaw("not json")).statusCode, 400);
    assert.equal((await server.postRaw(JSON.stringify({ links: "nope" }))).statusCode, 400);
    assert.equal((await server.postRaw(JSON.stringify({ links: [1, 2] }))).statusCode, 400);
    // An empty grid owes nothing — an ordinary state, not a failure. It has to be answered rather
    // than rejected: a page asks on every load, so a 400 here is a console error in every open tab
    // forever. The answer is the same `{ idle: true }` a `GET` with nothing running gives.
    const nothing = await server.post({});
    assert.equal(nothing.statusCode, 200);
    assert.deepEqual(body(nothing.text), { idle: true, running: false });
    assert.deepEqual(body((await server.get()).text), { idle: true, running: false }, "and nothing started");
  });
});
