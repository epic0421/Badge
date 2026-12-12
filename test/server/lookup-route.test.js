import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

// What a page is told about a clip lookup: the shape of the answer it polls, what a caller that
// arrived while one was running is given, and what a cancel reports. The scraping itself is
// lookup-jobs.test.js; here the stub answers on command so a case can ask about a lookup that is
// genuinely still running rather than racing one that already finished.
//
// The lookup stamps the grid singleton, which persists to DATA_DIR — point it at a throwaway folder.
const STATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "badge-lookup-route-"));
process.env.DATA_DIR = STATE_DIR;

const { handleLookup, handleLookupStatus, handleLookupCancel } = await import("../../src/routes/lookup.js");
const { resetLookupJobs } = await import("../../src/jobs/lookup-jobs.js");
const { collectionStore } = await import("../../src/collection/store.js");
const { clearUrlCache } = await import("../../src/medal/url-cache.js");

const REAL = "https://cdn.medal.tv/mediac/abc.mp4?auth=exp=9999999999~hmac=abc";
const link = (id) => `https://medal.tv/clips/${id}`;
// `scrapeClip` tries the content API first, so the id has to come out of either path.
const clipIdOf = (href) => href.match(/(?:clips|api\/content)\/([^/?#]+)/)?.[1] ?? "";

const apiAnswer = () =>
  new Response(
    JSON.stringify({ contentUrl: REAL, contentTitle: "clip", created: 1_700_000_000, poster: { displayName: "someone" } }),
    { status: 200, headers: { "content-type": "application/json" } },
  );

/** Answers every clip instantly, so a lookup is over before the case's next request. */
function instantClips() {
  const original = globalThis.fetch;
  globalThis.fetch = async () => apiAnswer();
  return { restore: () => (globalThis.fetch = original) };
}

/**
 * A lookup that only advances when the case says so: `next()` answers one clip, `release()` answers
 * the rest. Without it, an instant stub would have the lookup finished before the case could ask a
 * question about a *running* one.
 */
function gatedClips() {
  const original = globalThis.fetch;
  let open = 0;
  let openAll = false;
  let answered = 0;

  globalThis.fetch = async () => {
    while (!(openAll || open > 0)) await new Promise((resolve) => setTimeout(resolve, 2));
    if (!openAll) open -= 1;
    answered += 1;
    return apiAnswer();
  };

  return {
    answered: () => answered,
    next: () => (open += 1),
    release: () => (openAll = true),
    // Releasing on the way out matters: a lookup still parked on the gate keeps its workers spinning
    // on a timer forever, and the process never exits.
    restore: () => {
      openAll = true;
      globalThis.fetch = original;
    },
  };
}

/**
 * A lookup that answers clip ids in the order the case lists them, one at a time.
 *
 * A lookup stores a paste in paste order, so an answer only reaches a page once every link ahead of it
 * has been answered. A gate that released whichever worker happened to ask first would therefore leave
 * `done` at zero until the head of the paste was answered, and a case couldn't observe a lookup part
 * way through its answers.
 */
function orderedClips(order) {
  const original = globalThis.fetch;
  // How many links from the front of the paste may be answered.
  let allow = 0;
  let openAll = false;

  globalThis.fetch = async (href) => {
    const wanted = order.indexOf(clipIdOf(href));
    while (!(openAll || wanted < allow)) await new Promise((resolve) => setTimeout(resolve, 2));
    return apiAnswer();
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
        ? handleLookup(request, response)
        : request.method === "DELETE"
          ? handleLookupCancel(request, response, url)
          : handleLookupStatus(request, response, url),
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
    post: (links) => send("POST", "/lookup", JSON.stringify({ links })),
    postRaw: (body) => send("POST", "/lookup", body),
    get: (job, seen) => send("GET", `/lookup${job ? `?job=${job}` : ""}${seen !== undefined ? `&seen=${seen}` : ""}`),
    del: (job) => send("DELETE", `/lookup${job ? `?job=${job}` : ""}`),
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

const body = (text) => JSON.parse(text);

/**
 * One server, a clean grid and registry, and everything closed after. `stub` is the clip answer; a
 * case that needs to hold the lookup open passes a gated one, and it is installed here so the
 * ordering against the grid reset is fixed in one place.
 */
async function withLookup(stub, run) {
  resetLookupJobs();
  collectionStore.reset();
  clearUrlCache();
  const active = stub || instantClips();
  const server = await startServer();
  try {
    return await run(server);
  } finally {
    active.restore();
    await server.close();
    resetLookupJobs();
  }
}

/** Polls until the lookup says it has stopped, so a case never races the stub. */
async function drain(server, job) {
  for (let i = 0; i < 500; i++) {
    const snap = body((await server.get(job)).text);
    if (!snap.running) return snap;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw new Error("clip lookup never finished");
}

/** Polls until the lookup has answered at least `n` links. */
async function waitForDone(server, job, n) {
  for (let i = 0; i < 500; i++) {
    const snap = body((await server.get(job)).text);
    if (snap.done >= n) return snap;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw new Error(`clip lookup never reached ${n} answers`);
}

test("a POST answers 202 with the lookup's snapshot, and polling to the end reports every clip", async () => {
  await withLookup(null, async (server) => {
    const post = await server.post([link("aaa"), link("bbb")]);
    assert.equal(post.statusCode, 202, "the lookup is only queued at this point");
    const started = body(post.text);
    assert.equal(started.state, "running");
    assert.equal(started.total, 2);
    assert.equal(started.done, 0, "nothing has been read at the moment the caller is answered");
    // This request started the lookup, so the page may cancel it when it goes away.
    assert.equal(started.joined, false);
    // `queued`, not `added`: this job's snapshot already has an `added`, and it means clips that
    // reached the grid. A paste whose links partly failed must not be reported as having added every
    // link the user pasted.
    assert.equal(started.queued, 2);
    assert.equal(started.added, 0, "nothing has reached the grid at the moment the caller is answered");

    const snap = await drain(server, started.job);
    assert.deepEqual(
      { running: snap.running, total: snap.total, done: snap.done, added: snap.added, failed: snap.failed },
      { running: false, total: 2, done: 2, added: 2, failed: 0 },
    );
    // The point of the whole exercise: the clips are in the stored grid, not only in the answer.
    assert.deepEqual(
      collectionStore.get().map((card) => clipIdOf(card.link)).sort(),
      ["aaa", "bbb"],
    );
  });
});

test("a caller arriving while a lookup runs joins it and is told so", async () => {
  const clips = gatedClips();
  await withLookup(clips, async (server) => {
    const first = body((await server.post([link("aaa")])).text);
    const second = body((await server.post([link("bbb")])).text);

    assert.equal(second.job, first.job, "one lookup at a time");
    assert.equal(second.joined, true, "so the page knows the lookup isn't its own to cancel");
    assert.equal(second.queued, 1);

    clips.release();
    const snap = await drain(server, first.job);
    assert.equal(snap.total, 2);
    assert.equal(snap.done, 2);
  });
});

test("a GET with no job finds whichever lookup is running, and says so when there isn't one", async () => {
  const clips = gatedClips();
  await withLookup(clips, async (server) => {
    const idle = body((await server.get()).text);
    // An ordinary empty answer rather than a 404: a page asking "is anything running?" on boot must
    // not have to tell a quiet server apart from a broken one.
    assert.deepEqual(idle, { idle: true, running: false });

    const started = body((await server.post([link("aaa"), link("bbb")])).text);
    const found = body((await server.get()).text);
    assert.equal(found.job, started.job, "a page that never saw the lookup begin still finds it");
    assert.equal("joined" in found, false, "a plain GET isn't told it joined anything");

    clips.release();
    await drain(server, started.job);
  });
});

test("a GET for an id the server doesn't know is a 404, and a malformed one is a 400", async () => {
  await withLookup(null, async (server) => {
    assert.equal((await server.get("000000000000000000000000")).statusCode, 404);
    assert.equal((await server.get("not-a-job-id")).statusCode, 400);
  });
});

test("`?seen=` sends only the answers the caller hasn't reported", async () => {
  const order = ["aaa", "bbb", "ccc"];
  const clips = orderedClips(order);
  await withLookup(clips, async (server) => {
    const started = body((await server.post(order.map((id) => link(id)))).text);

    // Let exactly one answer land, then ask the same question two ways.
    clips.next();
    const one = await waitForDone(server, started.job, 1);
    assert.equal(one.running, true, "the lookup is still going, so its answers are still worth sending");
    assert.equal(one.done, 1);
    assert.equal(one.clips.length, 1, "a caller that has seen nothing is handed everything");
    assert.equal(one.clips[0].clip.url, REAL, "and the record is the card itself, ready to draw");

    const rest = body((await server.get(started.job, 1)).text);
    assert.deepEqual(rest.clips, [], "a caller caught up to the end is handed nothing");

    clips.release();
    const snap = await drain(server, started.job);
    assert.equal(snap.done, 3);
    // The page that started the lookup is still owed the records it hasn't reported, even though the
    // lookup is over — it holds no cards for clips the server stored. `drain` polls with no `seen`,
    // so it gets all three; the caller that reported one gets the other two.
    assert.equal(snap.clips.length, 3);
    assert.equal(body((await server.get(started.job, 1)).text).clips.length, 2);
    assert.equal(body((await server.get(started.job, 3)).text).clips.length, 0);
  });
});

test("a finished lookup is still addressable, and still answers with its clips", async () => {
  await withLookup(null, async (server) => {
    const started = body((await server.post([link("aaa")])).text);
    await drain(server, started.job);

    const done = body((await server.get(started.job)).text);
    assert.equal(done.running, false);
    assert.equal(done.done, 1);
    // The page that started the lookup never polled, so it's still owed the record: its own cards
    // don't hold the clip, the server's copy of the grid does.
    assert.equal(done.clips[0].clip.link, link("aaa"));
    assert.equal(done.clips[0].clip.url, REAL);
    // A caller that has reported it gets nothing more.
    assert.deepEqual(body((await server.get(started.job, 1)).text).clips, []);
  });
});

test("a cancel names the lookup it stops and reports where it got to", async () => {
  const ids = Array.from({ length: 40 }, (_, i) => `c${i}`);
  const clips = orderedClips(ids);
  await withLookup(clips, async (server) => {
    const started = body((await server.post(ids.map((id) => link(id)))).text);
    clips.next();
    clips.next();
    await waitForDone(server, started.job, 2);

    const cancelled = body((await server.del(started.job)).text);
    assert.deepEqual(Object.keys(cancelled).sort(), ["cancelled", "done", "job", "total"]);
    assert.equal(cancelled.cancelled, true);
    assert.equal(cancelled.total, 40);

    const snap = await drain(server, started.job);
    assert.equal(snap.running, false);
    assert.equal(snap.done, cancelled.done, "the counts a page is told match where the lookup really stopped");
    assert.ok(snap.done < snap.total, "and it really did stop short of the whole list");
  });
});

test("a cancel must name a lookup", async () => {
  const clips = gatedClips();
  await withLookup(clips, async (server) => {
    const started = body((await server.post([link("aaa"), link("bbb")])).text);
    // Falling back to "whichever is running" would let a stale page stop a paste a different tab
    // started a moment ago.
    assert.equal((await server.del()).statusCode, 400);
    assert.equal((await server.del("not-a-job-id")).statusCode, 400);
    // A well-formed id the server doesn't know is a different answer from a malformed one.
    assert.equal((await server.del("000000000000000000000000")).statusCode, 404);

    clips.release();
    await drain(server, started.job);
  });
});

test("a request with nothing usable in it is refused before anything is paid for", async () => {
  await withLookup(null, async (server) => {
    assert.equal((await server.postRaw("not json")).statusCode, 400);
    assert.equal((await server.postRaw(JSON.stringify({ links: "nope" }))).statusCode, 400);
    assert.equal((await server.postRaw(JSON.stringify({ links: [1, 2] }))).statusCode, 400);
    // An empty list is a page with nothing to look up — an ordinary state, but with no job to poll.
    const empty = await server.post([]);
    assert.equal(empty.statusCode, 400);
    assert.match(empty.text, /No clip links/);
    assert.deepEqual(body((await server.get()).text), { idle: true, running: false }, "and nothing started");
  });
});
