import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

// What a page is told about an add job: the shape of the answer it polls, what a caller that arrived
// while one was running is given, and what a cancel reports. The pipeline itself is add-jobs.test.js;
// here the stub answers on command so a case can ask about a job that is genuinely still running
// rather than racing one that already finished.
//
// The job stamps the grid singleton, which persists to DATA_DIR — point it at a throwaway folder.
const STATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "badge-add-route-"));
process.env.DATA_DIR = STATE_DIR;

const { handleAdd, handleAddStatus, handleAddCancel } = await import("../../src/routes/add.js");
const { resetAddJobs, activeAddJobCount } = await import("../../src/jobs/add-jobs.js");
const { queueStore } = await import("../../src/queue/store.js");
const { clearUrlCache } = await import("../../src/medal/url-cache.js");

const CDN = "https://cdn.medal.tv/mediac";
const PROFILE = "https://medal.tv/u/exampleuser";
const link = (id) => `https://medal.tv/clips/${id}`;
const videoUrl = (id) => `${CDN}/${id}.mp4?auth=exp=9999999999~hmac=abc`;
const clipIdOf = (href) => href.match(/(?:clips|api\/content)\/([^/?#]+)/)?.[1] ?? "";

const apiAnswer = (id) =>
  new Response(
    JSON.stringify({
      contentUrl: videoUrl(id),
      contentTitle: "clip",
      created: 1_700_000_000,
      poster: { displayName: "exampleuser" },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );

/** Answers every clip and every size instantly, so a job is over before the case's next request. */
function instantMedal() {
  const original = globalThis.fetch;
  globalThis.fetch = async (href, options = {}) => {
    if (new URL(href).host === "cdn.medal.tv") {
      return new Response(new Uint8Array(1), {
        status: 206,
        headers: { "content-range": "bytes 0-0/2048", "content-length": "1" },
      });
    }
    const id = clipIdOf(href);
    if (id && href.includes("/api/content/")) return apiAnswer(id);
    return new Response("{}", { status: 404, headers: { "content-type": "application/json" } });
  };
  return { restore: () => (globalThis.fetch = original) };
}

/**
 * A job that only advances when the case says so: `next()` answers one clip, `release()` answers the
 * rest. Without it, an instant stub would have the job finished before the case could ask a question
 * about a *running* one.
 */
function gatedMedal() {
  const original = globalThis.fetch;
  let open = 0;
  let openAll = false;
  let answered = 0;

  globalThis.fetch = async (href, options = {}) => {
    if (new URL(href).host === "cdn.medal.tv") {
      return new Response(new Uint8Array(1), {
        status: 206,
        headers: { "content-range": "bytes 0-0/2048", "content-length": "1" },
      });
    }
    while (!(openAll || open > 0)) await new Promise((resolve) => setTimeout(resolve, 2));
    if (!openAll) open -= 1;
    answered += 1;
    const id = clipIdOf(href);
    if (id && href.includes("/api/content/")) return apiAnswer(id);
    return new Response("{}", { status: 404, headers: { "content-type": "application/json" } });
  };

  return {
    answered: () => answered,
    next: () => (open += 1),
    release: () => (openAll = true),
    // Releasing on the way out matters: a job still parked on the gate keeps its pumps spinning on a
    // timer forever, and the process never exits.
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
        ? handleAdd(request, response)
        : request.method === "DELETE"
          ? handleAddCancel(request, response, url)
          : handleAddStatus(request, response, url),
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
        response.on("end", () => resolve({ statusCode: response.statusCode, headers: response.headers, text }));
      });
      req.on("error", reject);
      if (body !== undefined) {
        req.setHeader("content-type", "application/json");
        req.end(body);
      } else req.end();
    });

  return {
    post: (links, extra = {}) => send("POST", "/add", JSON.stringify(Object.keys(extra).length ? { links, ...extra } : { links })),
    postRaw: (body) => send("POST", "/add", body),
    get: (job, seen) => send("GET", `/add${job ? `?job=${job}` : ""}${seen !== undefined ? `&seen=${seen}` : ""}`),
    del: (job) => send("DELETE", `/add${job ? `?job=${job}` : ""}`),
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

const body = (text) => JSON.parse(text);

/**
 * One server, a clean grid and registry, and everything closed after. `stub` is the Medal answer; a
 * case that needs to hold the job open passes a gated one, and it is installed here so the ordering
 * against the grid reset is fixed in one place.
 */
/**
 * Yields macrotask turns so a pump that was already past its last `await` can finish.
 *
 * `activeAddJobCount()` drops the instant a job's state flips, which is a few promise hops before its
 * last pump writes the card it was in the middle of fetching. Waiting on the count alone is therefore
 * not the same as "nothing else is going to write", and a card that lands after the grid has been
 * cleared is a card the *next* case silently inherits.
 */
const settlePumps = async () => {
  for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

async function withAdd(stub, run) {
  // A case that ends while a job is still in flight would hand the next one pumps that call *this*
  // case's stub, so the counts a case reads are nobody else's. `resetAddJobs` forgets the registry;
  // it can't stop the pumps, so the case before this one has to have let go.
  for (let i = 0; activeAddJobCount() && i < 500; i++) await new Promise((resolve) => setTimeout(resolve, 2));
  assert.equal(activeAddJobCount(), 0, "the case before this one left a job running");
  // ...and the pumps it had already started get their turn before the grid is wiped, so a late card is
  // discarded here rather than surfacing three requests into an unrelated case.
  await settlePumps();

  resetAddJobs();
  queueStore.reset();
  clearUrlCache();
  const active = stub || instantMedal();
  const server = await startServer();
  try {
    return await run(server);
  } finally {
    // The stub has to stay installed until the case's own pumps have gone: a job still working would
    // otherwise be handed the real `fetch` and start asking Medal about clips from a finished case.
    for (let i = 0; activeAddJobCount() && i < 500; i++) await new Promise((resolve) => setTimeout(resolve, 2));
    await settlePumps();
    active.restore();
    await server.close();
    resetAddJobs();
  }
}

/** Polls until the job says it has stopped, so a case never races the stub. */
async function drain(server, job) {
  for (let i = 0; i < 500; i++) {
    const snap = body((await server.get(job)).text);
    if (!snap.running) return snap;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw new Error("add job never finished");
}

/** The card events in a snapshot — a size answer arrives beside each one, so counts need splitting. */
const cardsIn = (snapshot) => snapshot.events.filter((event) => event.clip || event.duplicate || event.failed);

/** Polls until the job has reported at least `n` cards, so a case never races the stub. */
async function waitForCards(server, job, n, seen = 0) {
  for (let i = 0; i < 500; i++) {
    const snap = body((await server.get(job, seen)).text);
    if (cardsIn(snap).length >= n) return snap;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw new Error(`add job never reported ${n} cards`);
}

test("a POST answers 202 with the job's snapshot, and polling to the end reports every clip", async () => {
  await withAdd(null, async (server) => {
    const post = await server.post([link("aaa"), link("bbb")]);
    assert.equal(post.statusCode, 202, "the work is only queued at this point");
    assert.match(post.headers["content-type"], /application\/json/);
    const started = body(post.text);
    assert.equal(started.state, "running");
    assert.equal(started.running, true);
    assert.equal(started.total, 2);
    // A job id is hex from crypto.randomBytes, and the page echoes it back on every poll.
    assert.match(started.job, /^[0-9a-f]{24}$/);
    // This request started the job, so the page may cancel it when it goes away.
    assert.equal(started.joined, false);
    assert.equal(started.queued, 2);
    assert.equal(started.added, 0, "nothing has reached the grid at the moment the caller is answered");
    assert.deepEqual(started.events, [], "and nothing has happened yet");

    const snap = await drain(server, started.job);
    assert.equal(snap.state, "finished");
    assert.equal(snap.running, false);
    assert.equal(snap.added, 2);
    assert.equal(snap.failed, 0);
    assert.equal(snap.phase, "done");
    // The cards are what a page draws its tiles from, and they're the server's own copies — a page
    // that reloaded mid-job has nothing else to draw from.
    const cards = snap.events.filter((event) => event.clip);
    assert.deepEqual(cards.map((event) => clipIdOf(event.link)).sort(), ["aaa", "bbb"]);
    assert.ok(cards.every((event) => event.clip.url === videoUrl(clipIdOf(event.link))));
    // The sizes are reported too, which is what lets the page that started the job paint them without
    // waiting for its next read of the queue.
    assert.equal(snap.events.filter((event) => "size" in event).length, 2);
  });
});

test("a GET with no job id answers the ordinary empty answer rather than a 404", async () => {
  await withAdd(null, async (server) => {
    // A page asks this once per load ("is anything running?"). A 404 on every tick would be a console
    // error in every open tab over nothing at all having gone wrong.
    const idle = await server.get();
    assert.equal(idle.statusCode, 200);
    assert.deepEqual(body(idle.text), { idle: true, running: false });
  });
});

test("a GET naming a job that isn't there is a 404, and a malformed id is a 400", async () => {
  await withAdd(null, async (server) => {
    assert.equal((await server.get("a".repeat(24))).statusCode, 404);
    assert.equal((await server.get("not-a-job-id")).statusCode, 400, "a typo or a probe, not a job");
  });
});

test("a second POST joins the running job rather than starting a second one", async () => {
  const medal = gatedMedal();
  await withAdd(medal, async (server) => {
    const first = body((await server.post([link("aaa")])).text);
    const second = body((await server.post([link("bbb"), link("aaa")])).text);

    assert.equal(second.job, first.job, "the same job answers both callers");
    assert.equal(second.joined, true, "and the second is told it joined");
    assert.equal(second.queued, 1, "the link it repeated isn't counted as new work");
    assert.equal(activeAddJobCount(), 1, "one job, not two");

    medal.next();
    medal.next();
    const snap = await drain(server, first.job);
    assert.equal(snap.added, 2, "and both links were worked on");
  });
});

test("a poll is only sent the events it hasn't seen", async () => {
  const medal = gatedMedal();
  await withAdd(medal, async (server) => {
    const started = body((await server.post([link("aaa"), link("bbb")])).text);

    medal.next();
    // The head of the paste has to be answered before anything reaches a page, because the grid's
    // order is the order the links were pasted.
    const first = await waitForCards(server, started.job, 1, 0);
    assert.deepEqual(cardsIn(first).map((event) => clipIdOf(event.link)), ["aaa"], "one card, in paste order");

    medal.next();
    const second = await waitForCards(server, started.job, 1, first.events.length);
    assert.deepEqual(cardsIn(second).map((event) => clipIdOf(event.link)), ["bbb"], "only what's new");
    assert.equal(second.added, 2, "while the totals still describe the whole job");

    medal.release();
    await drain(server, started.job);
  });
});

test("a DELETE stops the job by id, and refuses to guess which job was meant", async () => {
  const medal = gatedMedal();
  await withAdd(medal, async (server) => {
    // A cancel that fell back to "whichever job is running" would let a stale page stop work a
    // different tab started a moment ago.
    assert.equal((await server.del()).statusCode, 400);
    assert.equal((await server.del("nope")).statusCode, 400);

    // The server answers a paste with nothing left to do with an idle snapshot that carries no job id
    // at all — correct, but it means this case has to know it actually got a job before it asks the
    // server to cancel one. Without this the failure three lines later is "not valid JSON".
    const post = await server.post([link("aaa")]);
    assert.equal(post.statusCode, 202, `the job should have started, but the server said: ${post.text}`);
    const started = body(post.text);
    assert.ok(started.job, "a started job answers with its id");

    const cancelled = body((await server.del(started.job)).text);
    assert.equal(cancelled.cancelled, true);
    assert.equal(cancelled.job, started.job);

    const snap = await drain(server, started.job);
    assert.equal(snap.state, "cancelled");
    assert.equal(snap.running, false);

    // Cancelling twice is free: the second caller is a page that didn't hear about the first.
    assert.equal(body((await server.del(started.job)).text).cancelled, false);
    medal.release();
  });
});

test("a body that isn't a list of links is refused with a sentence a page can show", async () => {
  await withAdd(null, async (server) => {
    for (const raw of ["not json at all", "[]", "{}", '{"links":"https://medal.tv/clips/aaa"}', '{"links":[5]}', '{"links":[null]}']) {
      const response = await server.postRaw(raw);
      assert.equal(response.statusCode, 400, `${raw} was accepted`);
      assert.match(response.headers["content-type"], /text\/plain/);
      assert.ok(response.text.length > 10, `${raw} came back with nothing to show the user`);
    }
    assert.equal(activeAddJobCount(), 0, "and none of them started a job");
  });
});

test("a request with nothing usable in it is refused, not started", async () => {
  await withAdd(null, async (server) => {
    const response = await server.post([]);
    assert.equal(response.statusCode, 400);
    assert.match(response.text, /Nothing to fetch/);
    assert.equal(activeAddJobCount(), 0);
  });
});

test("a paste of links that aren't Medal's is refused, not started", async () => {
  await withAdd(null, async (server) => {
    // The page filters these out before asking, so this is a scripted client — and the answer it
    // deserves is "those aren't Medal links", not a job that reports a failure per line.
    const response = await server.post(["http://169.254.169.254/latest", "https://evil.com/u/x", "https://cdn.medal.tv/v.mp4"]);
    assert.equal(response.statusCode, 400);
    assert.match(response.text, /aren't Medal links/);
    assert.equal(activeAddJobCount(), 0, "and no job was started to fail them one at a time");
  });
});

test("a paste mixing Medal links with someone else's keeps only the Medal ones", async () => {
  await withAdd(null, async (server) => {
    const started = body((await server.post([link("aaa"), "https://evil.com/clips/zzz", "https://evil.com/u/x"])).text);
    assert.equal(started.total, 1, "the job was given the Medal link and nothing else");

    const snap = await drain(server, started.job);
    assert.equal(snap.state, "finished");
    assert.equal(snap.total, 1);
    assert.deepEqual(queueStore.get().map((card) => clipIdOf(card.link)), ["aaa"]);
  });
});

test("a Medal link with no scheme or an uppercase host still counts", async () => {
  // Both are spellings people actually paste, and both name a real clip. Dropping them would tell
  // the user "those aren't Medal links" about a link that works everywhere else in the app.
  //
  // One `withAdd` per spelling, because they are the *same clip*: canonicalising them means the
  // second paste of the three is correctly told "nothing new", which is indistinguishable from a
  // refusal unless each starts from an empty grid.
  for (const [raw, resolves] of [
    ["medal.tv/clips/abc", true],
    ["https://MEDAL.TV/clips/abc", true],
    // A profile is routed, not fetched as a clip, and this stub has nothing behind this name — so it
    // is only checked for being routed at all.
    ["https://medal.tv/u/ExampleUser", false],
  ]) {
    await withAdd(null, async (server) => {
      const response = await server.post([raw]);
      assert.equal(response.statusCode, 202, `${raw} was refused`);
      const snap = await drain(server, body(response.text).job);
      assert.equal(snap.total, 1, `${raw} wasn't routed as a Medal link`);
      if (resolves) {
        // The discriminating half: before the link was canonicalised, both spellings were routed but
        // the strict fetcher refused them, so each arrived here as `failed: 1`.
        assert.equal(snap.failed, 0, `${raw} was routed but couldn't be fetched`);
        assert.equal(snap.urlsFailed, 0, `${raw} was fetched but its link couldn't be resolved`);
      }
    });
  }
});

test("the same clip pasted in two spellings is one clip, not two", async () => {
  await withAdd(null, async (server) => {
    const first = await server.post(["medal.tv/clips/abc"]);
    assert.equal(first.statusCode, 202);
    await drain(server, body(first.text).job);

    // Now that the bare spelling resolves at all, a second paste of the same clip under a different
    // spelling has to be recognised as the clip the grid already holds.
    const second = await server.post(["https://MEDAL.TV/clips/abc"]);
    assert.equal(second.statusCode, 200, "the same clip under another spelling is nothing new");
    assert.equal(body(second.text).nothingNew, true);
    assert.equal(queueStore.get().filter((card) => clipIdOf(card.link) === "abc").length, 1);
  });
});

test("a profile link and a clip link go to the same endpoint", async () => {
  await withAdd(null, async (server) => {
    // The page doesn't classify what it pasted. It sends the links and the job works out that one is
    // a profile and one is a clip — which is the whole point of the endpoint.
    const started = body((await server.post([PROFILE, link("aaa")])).text);
    assert.equal(started.total, 2);

    const snap = await drain(server, started.job);
    assert.equal(snap.state, "finished");
    assert.equal(snap.added, 1, "the profile has no clips in this stub, so only the pasted clip arrived");
    assert.ok(queueStore.get().some((card) => clipIdOf(card.link) === "aaa"));
  });
});

test("a forced re-ask is accepted and reaches the job", async () => {
  await withAdd(null, async (server) => {
    const started = body((await server.post([link("aaa")], { force: true })).text);
    assert.equal(started.joined, false);
    await drain(server, started.job);
    assert.equal(queueStore.get().length, 1);
  });
});

test("a sweep with no links asks the server to finish its own grid", async () => {
  await withAdd(null, async (server) => {
    // A grid an earlier job left behind: a clip with a link that was never measured. The page has no
    // way to ask about it without sending a copy of the grid, so it says "finish what's there" and
    // names nothing.
    queueStore.addClips([{ link: link("owed"), url: videoUrl("owed"), title: "t", date: null }]);

    const response = await server.post([], { sweep: true });
    assert.equal(response.statusCode, 202);
    const started = body(response.text);
    assert.equal(started.running, true);

    const snap = await drain(server, started.job);
    assert.equal(snap.state, "finished");
    assert.equal(queueStore.get()[0].probed, true, "the outstanding clip was measured");
  });
});

test("a sweep that finds nothing owed is an ordinary nothing-to-do, not an error", async () => {
  await withAdd(null, async (server) => {
    // An empty grid, or one where every clip is finished. A page asks this on every load, so a 400
    // here would be a console error in every tab over nothing having gone wrong.
    const response = await server.post([], { sweep: true });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(body(response.text), { idle: true, running: false, nothingNew: true });
    assert.equal(activeAddJobCount(), 0);
  });
});
