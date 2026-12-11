import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

// What a page is told about a link walk: the shape of the answer it polls, what a caller that
// arrived while one was running is given, and what a cancel reports. The walking itself is
// link-jobs.test.js; here the stub answers on command so a case can ask about a walk that is
// genuinely still running rather than racing one that already finished.
//
// The walk stamps the grid singleton, which persists to DATA_DIR — point it at a throwaway folder.
const STATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "badge-links-route-"));
process.env.DATA_DIR = STATE_DIR;

const { handleLinks, handleLinksStatus, handleLinksCancel } = await import("../../src/routes/links.js");
const { resetLinkJobs } = await import("../../src/jobs/link-jobs.js");
const { collectionStore } = await import("../../src/collection/store.js");
const { clearUrlCache } = await import("../../src/medal/url-cache.js");

const REAL = "https://cdn.medal.tv/mediac/abc.mp4?auth=exp=9999999999~hmac=abc";
const link = (id) => `https://medal.tv/clips/${id}`;
const cards = (...ids) => ids.map((id) => ({ link: link(id), title: "t", selected: true }));

const page = () =>
  new Response(
    `<script type="application/ld+json">${JSON.stringify({ "@type": "VideoObject", contentUrl: REAL })}</script>`,
    { status: 200, headers: { "content-type": "text/html" } },
  );

/** Answers every clip page instantly, so a walk is over before the case's next request. */
function instantPages() {
  const original = globalThis.fetch;
  globalThis.fetch = async () => page();
  return { restore: () => (globalThis.fetch = original) };
}

/**
 * A walk that only advances when the case says so: `next()` answers one clip page, `release()`
 * answers the rest. Without it, an instant stub would have the walk finished before the case could
 * ask a question about a *running* one.
 */
function gatedPages() {
  const original = globalThis.fetch;
  let open = 0;
  let openAll = false;
  let answered = 0;

  globalThis.fetch = async () => {
    while (!(openAll || open > 0)) await new Promise((resolve) => setTimeout(resolve, 2));
    if (!openAll) open -= 1;
    answered += 1;
    return page();
  };

  return {
    answered: () => answered,
    next: () => (open += 1),
    release: () => (openAll = true),
    // Releasing on the way out matters: a walk still parked on the gate keeps its workers spinning
    // on a timer forever, and the process never exits.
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
        ? handleLinks(request, response)
        : request.method === "DELETE"
          ? handleLinksCancel(request, response, url)
          : handleLinksStatus(request, response, url),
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
    post: (links) => send("POST", "/links", JSON.stringify({ links })),
    postRaw: (body) => send("POST", "/links", body),
    get: (job, seen) => send("GET", `/links${job ? `?job=${job}` : ""}${seen !== undefined ? `&seen=${seen}` : ""}`),
    del: (job) => send("DELETE", `/links${job ? `?job=${job}` : ""}`),
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

const body = (text) => JSON.parse(text);

/**
 * One server, a clean grid and registry, and everything closed after. `stub` is the clip-page
 * answer; a case that needs to hold the walk open passes a gated one, and it is installed here so
 * the ordering against the grid reset is fixed in one place.
 */
async function withLinks(stub, cards, run) {
  resetLinkJobs();
  collectionStore.reset();
  clearUrlCache();
  if (cards?.length) collectionStore.addClips(cards);
  const active = stub || instantPages();
  const server = await startServer();
  try {
    return await run(server);
  } finally {
    active.restore();
    await server.close();
    resetLinkJobs();
  }
}

/** Polls until the walk says it has stopped, so a case never races the stub. */
async function drain(server, job) {
  for (let i = 0; i < 500; i++) {
    const snap = body((await server.get(job)).text);
    if (!snap.running) return snap;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw new Error("link walk never finished");
}

/** Polls until the walk has answered at least `n` clips. */
async function waitForDone(server, job, n) {
  for (let i = 0; i < 500; i++) {
    const snap = body((await server.get(job)).text);
    if (snap.done >= n) return snap;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw new Error(`link walk never reached ${n} answers`);
}

test("a POST answers 202 with the walk's snapshot, and polling to the end reports every clip", async () => {
  await withLinks(null, cards("aaa", "bbb"), async (server) => {
    const post = await server.post([link("aaa"), link("bbb")]);
    assert.equal(post.statusCode, 202, "the walk is only queued at this point");
    const started = body(post.text);
    assert.equal(started.state, "running");
    assert.equal(started.total, 2);
    assert.equal(started.done, 0, "nothing has been read at the moment the caller is answered");
    // This request started the walk, so the page may cancel it when it goes away.
    assert.equal(started.joined, false);
    assert.equal(started.added, 2);

    const snap = await drain(server, started.job);
    assert.deepEqual(
      { running: snap.running, total: snap.total, done: snap.done, failed: snap.failed, unanswered: snap.unanswered },
      { running: false, total: 2, done: 2, failed: 0, unanswered: 0 },
    );
    // The point of the whole exercise: the urls are in the stored grid, not only in the answer.
    assert.deepEqual(collectionStore.get().map((c) => c.url), [REAL, REAL]);
  });
});

test("a caller arriving while a walk runs joins it and is told so", async () => {
  const pages = gatedPages();
  await withLinks(pages, cards("aaa", "bbb"), async (server) => {
    const first = body((await server.post([link("aaa")])).text);
    const second = body((await server.post([link("bbb")])).text);

    assert.equal(second.job, first.job, "one walk at a time");
    assert.equal(second.joined, true, "so the page knows the walk isn't its own to cancel");
    assert.equal(second.added, 1);

    pages.release();
    const snap = await drain(server, first.job);
    assert.equal(snap.total, 2);
    assert.equal(snap.done, 2);
  });
});

test("a GET with no job finds whichever walk is running, and says so when there isn't one", async () => {
  const pages = gatedPages();
  await withLinks(pages, cards("aaa", "bbb"), async (server) => {
    const idle = body((await server.get()).text);
    // An ordinary empty answer rather than a 404: a page asking "is anything running?" on boot must
    // not have to tell a quiet server apart from a broken one.
    assert.deepEqual(idle, { idle: true, running: false });

    const started = body((await server.post([link("aaa"), link("bbb")])).text);
    const found = body((await server.get()).text);
    assert.equal(found.job, started.job, "a page that never saw the walk begin still finds it");
    assert.equal("joined" in found, false, "a plain GET isn't told it joined anything");

    pages.release();
    await drain(server, started.job);
  });
});

test("a GET for an id the server doesn't know is a 404, and a malformed one is a 400", async () => {
  await withLinks(null, [], async (server) => {
    assert.equal((await server.get("000000000000000000000000")).statusCode, 404);
    assert.equal((await server.get("not-a-job-id")).statusCode, 400);
  });
});

test("`?seen=` sends only the answers the caller hasn't reported", async () => {
  const pages = gatedPages();
  const grid = cards("aaa", "bbb", "ccc");
  await withLinks(pages, grid, async (server) => {
    const started = body((await server.post(grid.map((c) => c.link))).text);

    // Let exactly one answer land, then ask the same question two ways.
    pages.next();
    const one = await waitForDone(server, started.job, 1);
    assert.equal(one.running, true, "the walk is still going, so its answers are still worth sending");
    assert.equal(one.done, 1);
    assert.equal(one.urls.length, 1, "a caller that has seen nothing is handed everything");

    const rest = body((await server.get(started.job, 1)).text);
    assert.deepEqual(rest.urls, [], "a caller caught up to the end is handed nothing");

    pages.release();
    const snap = await drain(server, started.job);
    assert.equal(snap.done, 3);
    // The page that started the walk is still owed the answers it hasn't reported, even though the
    // walk is over — its own cards don't hold them. `drain` polls with no `seen`, so it gets all
    // three; the caller that reported one gets the other two.
    assert.equal(snap.urls.length, 3);
    assert.equal(body((await server.get(started.job, 1)).text).urls.length, 2);
    assert.equal(body((await server.get(started.job, 3)).text).urls.length, 0);
    assert.equal(collectionStore.get().filter((c) => c.url === REAL).length, 3);
  });
});

test("a finished walk is still addressable, and still answers with its urls", async () => {
  await withLinks(null, cards("aaa"), async (server) => {
    const started = body((await server.post([link("aaa")])).text);
    await drain(server, started.job);

    const done = body((await server.get(started.job)).text);
    assert.equal(done.running, false);
    assert.equal(done.done, 1);
    // The page that started the walk never polled, so it's still owed the answer: its own cards don't
    // hold the url, the server's copy of the grid does.
    assert.deepEqual(done.urls, [{ link: link("aaa"), url: REAL }]);
    // A caller that has reported it gets nothing more.
    assert.deepEqual(body((await server.get(started.job, 1)).text).urls, []);
    assert.equal(collectionStore.get()[0].url, REAL);
  });
});

test("a cancel names the walk it stops and reports where it got to", async () => {
  const pages = gatedPages();
  await withLinks(pages, [], async (server) => {
    const started = body((await server.post(Array.from({ length: 40 }, (_, i) => link(`c${i}`)))).text);
    pages.next();
    pages.next();
    await waitForDone(server, started.job, 2);

    const cancelled = body((await server.del(started.job)).text);
    assert.deepEqual(Object.keys(cancelled).sort(), ["cancelled", "done", "job", "total"]);
    assert.equal(cancelled.cancelled, true);
    assert.equal(cancelled.total, 40);

    const snap = await drain(server, started.job);
    assert.equal(snap.running, false);
    assert.equal(snap.done, cancelled.done, "the counts a page is told match where the walk really stopped");
    assert.ok(snap.done < snap.total, "and it really did stop short of the whole list");
  });
});

test("a cancel must name a walk", async () => {
  const pages = gatedPages();
  await withLinks(pages, [], async (server) => {
    const started = body((await server.post([link("aaa"), link("bbb")])).text);
    // Falling back to "whichever is running" would let a stale page stop a fetch a different tab
    // started a moment ago.
    assert.equal((await server.del()).statusCode, 400);
    assert.equal((await server.del("not-a-job-id")).statusCode, 400);
    // A well-formed id the server doesn't know is a different answer from a malformed one.
    assert.equal((await server.del("000000000000000000000000")).statusCode, 404);

    pages.release();
    await drain(server, started.job);
  });
});

test("a request with nothing usable in it is refused before anything is paid for", async () => {
  await withLinks(null, [], async (server) => {
    assert.equal((await server.postRaw("not json")).statusCode, 400);
    assert.equal((await server.postRaw(JSON.stringify({ links: "nope" }))).statusCode, 400);
    assert.equal((await server.postRaw(JSON.stringify({ links: [1, 2] }))).statusCode, 400);
    // An empty list is a page with nothing to chase — an ordinary state, but with no job to poll.
    const empty = await server.post([]);
    assert.equal(empty.statusCode, 400);
    assert.match(empty.text, /No clip links/);
    assert.deepEqual(body((await server.get()).text), { idle: true, running: false }, "and nothing started");
  });
});
