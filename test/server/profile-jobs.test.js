import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

// A profile read belongs to the server, not to the request that started it, so these tests are about
// the conversation around the scrape: what a page is told as pages land, what it's given when it
// arrives halfway through (the reload), and what a cancel reports. The Medal walking itself is
// covered by the guest-session tests; here Medal is a stub.
//
// The conversation is a question and an answer rather than a stream: `POST /profile` answers `202`
// with the scrape's snapshot, and `GET /profile` answers the same snapshot again on demand, with
// `?seen=` saying how much the caller already holds. That removes the awkward parts of the stream
// tests — no line buffering, no race about whether a viewer attached before a page was written —
// because each answer is complete on its own.

const { handleProfile, handleProfileStatus, handleProfileCancel } = await import("../../src/routes/profile.js");
const { activeProfileJobCount, findJob, resetProfileJobs } = await import("../../src/jobs/profile-jobs.js");

const PROFILE = "https://medal.tv/u/example";
const PAGE_SIZE = 60; // must match src/medal/profile.js
const TOTAL = 180; // three full pages, then an empty one that ends the walk

/**
 * A clip record in the shape Medal's content API sends. The dates are deliberately scrambled
 * against the feed order — `i * 37` steps through every residue mod 180, so all dates differ and
 * none of them arrive in order — which is what makes "the finished list is the sorted one" an
 * assertion rather than a tautology.
 */
function clipRecord(i) {
  return {
    contentId: `clip-${i}`,
    poster: { displayName: "testuser" },
    contentTitle: `Clip ${i}`,
    category: { categoryId: 7, categoryName: "Rocket League" },
    created: Date.UTC(2024, 4, 1) - ((i * 37) % TOTAL) * 60_000,
    contentUrl: `https://cdn.medal.tv/mediac/clip-${i}.mp4`,
    thumbnailUrl: `https://cdn.medal.tv/thumbs/clip-${i}.jpg`,
    contentShareUrl: `https://medal.tv/clips/clip-${i}`,
    requireLogin: false,
  };
}

/**
 * Stubs Medal's profile page, guest sign-up and clip feed. `holdFromOffset` parks every clip page
 * at or beyond that offset until `release()` — that's how a test keeps a scrape genuinely
 * mid-flight, so a snapshot can be asserted at an exact count rather than raced.
 */
function fakeMedal({ holdFromOffset = Infinity } = {}) {
  let releaseGate;
  const gate = new Promise((resolve) => (releaseGate = resolve));
  let released = false;

  const handler = async (url) => {
    const target = new URL(url);

    if (target.pathname.startsWith("/u/")) {
      return new Response('<html>{"profileId":"129050"}</html>', { status: 200 });
    }
    if (target.pathname === "/api/users") {
      return jsonResponse({ auth: { userId: "999", key: "guest-key" } });
    }
    if (target.pathname === "/api/content") {
      const offset = Number(target.searchParams.get("offset"));
      if (offset >= holdFromOffset && !released) await gate;
      const page = [];
      for (let i = offset; i < Math.min(offset + PAGE_SIZE, TOTAL); i++) page.push(clipRecord(i));
      return jsonResponse(page);
    }
    return new Response("nope", { status: 404 });
  };

  return {
    handler,
    release: () => {
      released = true;
      releaseGate();
    },
  };
}

const jsonResponse = (value) =>
  new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });

/**
 * One server per test, so a POST and the GETs that follow it share the module's job store. The
 * store is module-global, so each test drains its scrape and resets the store on the way out.
 */
async function startServer() {
  const server = http.createServer((request, response) => {
    const url = new URL(request.url, "http://localhost");
    // `Promise.resolve` because the GET handler answers in the same tick and returns nothing; the
    // real router awaits every handler, which copes with both.
    const work = Promise.resolve(
      request.method === "POST"
        ? handleProfile(request, response)
        : request.method === "DELETE"
          ? handleProfileCancel(request, response, url)
          : handleProfileStatus(request, response, url),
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
    post: (url = PROFILE) => send("POST", "/profile", JSON.stringify({ url })),
    /** Sends an arbitrary body, for the cases where there's no usable url to send. */
    postRaw: (body) => send("POST", "/profile", body),
    get: (job, seen) => send("GET", `/profile${job ? `?job=${job}` : ""}${seen ? `&seen=${seen}` : ""}`),
    del: (job) => send("DELETE", `/profile?job=${job}`),
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

const body = (text) => JSON.parse(text);

/** Starts a scrape and asserts the `202` every caller gets, returning its snapshot. */
async function startScrape(server, url = PROFILE) {
  const result = await server.post(url);
  assert.equal(result.statusCode, 202, `scrape was refused: ${result.text}`);
  assert.match(result.headers["content-type"], /application\/json/);
  const snapshot = body(result.text);
  assert.match(snapshot.job, /^[0-9a-f-]{36}$/);
  assert.equal(snapshot.state, "running");
  assert.equal(snapshot.running, true);
  return { started: snapshot, job: snapshot.job };
}

/**
 * Polls until the answer matches, the way a page does.
 *
 * A test that wants to assert on a mid-scrape snapshot needs the scrape to have *reached* the count
 * it's asserting on; a fixed pause was a race. Asking until the answer says so is deterministic and
 * is exactly what the browser does.
 */
async function pollUntil(server, jobId, predicate, label = "matching snapshot", seen) {
  for (let attempt = 0; attempt < 600; attempt++) {
    const answer = await server.get(jobId, seen);
    assert.equal(answer.statusCode, 200, `poll for ${label} failed: ${answer.text}`);
    const snapshot = body(answer.text);
    if (predicate(snapshot)) return snapshot;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`scrape ${jobId} never gave ${label}`);
}

const atLeast = (count) => (snapshot) => snapshot.count >= count;
const finished = (snapshot) => !snapshot.running;

/** Runs a scrape to its end and hands back the last answer, which is the outcome. */
async function finishScrape(server, jobId) {
  return pollUntil(server, jobId, finished, "a finished scrape");
}

/** Runs `body` with a server and a stubbed Medal in place, leaving no job and no scrape behind. */
async function withMedal(medal, run) {
  const server = await startServer();
  const original = globalThis.fetch;
  globalThis.fetch = medal.handler;
  try {
    return await run(server);
  } finally {
    globalThis.fetch = original;
    medal.release();
    await server.close();
    resetProfileJobs();
  }
}

test("a POST answers 202 with a snapshot, and polling to the end gives the whole profile", async () => {
  // Parked on its first page so the second poll below is guaranteed to catch the scrape while it's
  // still running, rather than racing it.
  const medal = fakeMedal({ holdFromOffset: 0 });
  await withMedal(medal, async (server) => {
    const { started, job } = await startScrape(server);
    assert.deepEqual(
      { job: started.job, url: started.url, state: started.state, count: started.count, clips: started.clips, newClips: started.newClips },
      { job: started.job, url: PROFILE, state: "running", count: 0, clips: [], newClips: [] },
      "nothing has been read at the moment the caller is answered",
    );
    // This request started the scrape, so the page may cancel it when it goes away.
    assert.equal(started.joined, false);

    // A second page asking about the same scrape, to prove the answer isn't tied to the request that
    // started it.
    const other = body((await server.get()).text);
    assert.equal(other.job, job, "a page that never saw the scrape begin still finds it");
    // `joined` is only ever sent to a page that asked for the scrape, and only so it knows whether
    // the job is its own to cancel. A page that just asked a question gets no flag rather than a
    // `false` it would have to interpret.
    assert.equal("joined" in other, false, "a plain GET isn't told it joined anything");

    medal.release();
    const final = await finishScrape(server, job);

    assert.equal(final.state, "finished");
    assert.equal(final.running, false);
    assert.equal(final.username, "testuser");
    assert.equal(final.error, "");
    assert.equal(final.note, "", "a profile read to its end has nothing to apologise for");
    assert.equal(final.count, TOTAL);
    assert.equal(final.clips.length, TOTAL, "the finished answer carries the whole list");
    assert.equal(new Set(final.clips.map((clip) => clip.link)).size, TOTAL);
    assert.deepEqual(final.newClips, [], "there's nothing left to send once it's over");
  });
});

test("each poll is sent only the clips that arrived since the last one", async () => {
  // The `?seen=` optimisation, which is the only reason a thousand-clip profile isn't re-sent to
  // every open tab on every poll. Asserted as an invariant rather than as fixed page counts: how
  // many pages have landed by the time a poll comes back is a race, but "you were told everything
  // you hadn't been told before, and nothing you had" never is.
  // Parked on the very first page, so the first poll is guaranteed to find nothing new — the case a
  // page must treat as "still going", not as an error.
  const medal = fakeMedal({ holdFromOffset: 0 });
  await withMedal(medal, async (server) => {
    const { job } = await startScrape(server);

    let seen = 0;
    let told = 0;
    const links = new Set();
    let sawAnEmptyPoll = false;
    let final;

    for (let attempt = 0; attempt < 200; attempt += 1) {
      // The first poll goes out while the scrape is still parked on its first page, so it really
      // does find nothing new; the rest of the walk is then let run.
      if (attempt > 0) medal.release();
      const answer = body((await server.get(job, seen)).text);
      if (answer.running) {
        assert.equal(
          answer.newClips.length,
          answer.count - seen,
          "a poll is told exactly the clips it hadn't been told before",
        );
        assert.deepEqual(answer.clips, [], "while the scrape runs, the unseen part is all that goes out");
        if (answer.newClips.length === 0) sawAnEmptyPoll = true;
        for (const clip of answer.newClips) links.add(clip.link);
        told += answer.newClips.length;
      } else {
        final = answer;
        break;
      }
      seen = answer.count;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }

    assert.ok(final, "the scrape never finished within the polling budget");
    assert.equal(final.clips.length, TOTAL, "the finished answer ignores `seen` and sends the whole list");
    assert.equal(links.size, told, "across the polls, no clip was sent twice");
    assert.ok(sawAnEmptyPoll, "a poll with nothing new is a normal answer, not an error");
  });
});

test("once the scrape is over, the whole list is sent regardless of `seen`", async () => {
  // Finishing is the moment the order becomes the one the collection is meant to read, so a page
  // holding 120 clips in arrival order has to be handed the sorted list rather than the last page.
  const medal = fakeMedal({ holdFromOffset: 120 });
  await withMedal(medal, async (server) => {
    const { job } = await startScrape(server);
    await pollUntil(server, job, atLeast(120), "two pages", 0);
    medal.release();
    await finishScrape(server, job);

    const late = body((await server.get(job, 120)).text);
    assert.equal(late.clips.length, TOTAL, "a page that thinks it has 120 is still given all 180");
    assert.deepEqual(late.newClips, []);
  });
});

test("the finished list is newest-first even though the pages arrived in feed order", async () => {
  await withMedal(fakeMedal(), async (server) => {
    const { job } = await startScrape(server);

    // Collect the arrival order by polling, which is the only way to see it: the scrape reads both
    // ends of the feed and then game by game, so pages land out of order.
    let seen = 0;
    const arrival = [];
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const answer = body((await server.get(job, seen)).text);
      arrival.push(...answer.newClips.map((clip) => clip.date));
      seen = answer.count;
      if (!answer.running) break;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }

    const dates = body((await server.get(job)).text).clips.map((clip) => clip.date);
    assert.equal(dates.length, TOTAL);
    assert.deepEqual([...dates].sort().reverse(), dates, "the finished list must read newest-first");
    // The feed order really was different, otherwise the assertion above would prove nothing.
    assert.notDeepEqual(arrival, dates, "and it isn't the order the clips happened to arrive in");
  });
});

test("a page that arrives mid-scrape is given everything read so far", async () => {
  // This is the reload. Two pages have landed, the scrape is parked on the third, and a page that
  // never saw the first two has to be brought up to date in one answer.
  const medal = fakeMedal({ holdFromOffset: 120 });
  await withMedal(medal, async (server) => {
    const { job } = await startScrape(server);
    const running = await pollUntil(server, job, atLeast(120), "two pages", 0);

    // A page that has lost its grid sends no `seen`, so it's handed everything — which is exactly
    // what a page that has lost its grid needs. While the scrape runs, that list rides in
    // `newClips`; `clips` is reserved for the finished answer, so a long profile isn't serialised
    // twice on every poll.
    const late = body((await server.get(job)).text);
    assert.equal(late.job, job, "the same scrape, not a second one for the same profile");
    assert.deepEqual(
      { state: late.state, url: late.url, count: late.count },
      { state: "running", url: PROFILE, count: 120 },
    );
    assert.equal(late.newClips.length, 120, "everything read so far, in one answer");
    assert.deepEqual(
      late.newClips.map((clip) => clip.link),
      running.newClips.map((clip) => clip.link),
      "the page that has been polling was fed the same clips",
    );

    medal.release();
    const final = await finishScrape(server, job);
    assert.equal(final.clips.length, TOTAL);
  });
});

test("a page that stops asking does not stop the scrape", async () => {
  // The tab closing. Nothing is left attached, and the scrape still reads the whole profile.
  const medal = fakeMedal({ holdFromOffset: 60 });
  await withMedal(medal, async (server) => {
    const { job } = await startScrape(server);
    await pollUntil(server, job, atLeast(60), "the first page", 0);

    medal.release();
    const final = await finishScrape(server, job);
    assert.equal(final.state, "finished");
    assert.equal(final.count, TOTAL, "the scrape finished with nobody watching");
  });
});

test("GET ?job= answers a finished scrape, so a page that comes back late is told how it ended", async () => {
  await withMedal(fakeMedal(), async (server) => {
    const { job } = await startScrape(server);
    await finishScrape(server, job);

    const late = await server.get(job);
    assert.equal(late.statusCode, 200);
    const snapshot = body(late.text);
    assert.equal(snapshot.state, "finished", "a finished scrape must not look like it's still going");
    assert.equal(snapshot.running, false);
    assert.equal(snapshot.clips.length, TOTAL, "the list comes with the answer, not separately");
    assert.equal(snapshot.username, "testuser");
  });
});

test("GET with no job answers the scrape that's running, and says so when there isn't one", async () => {
  const medal = fakeMedal({ holdFromOffset: 0 });
  await withMedal(medal, async (server) => {
    // A page asks this on a timer, so "nothing is running" is an ordinary answer rather than a
    // missing resource — a 404 here is a console error in every open tab, every few seconds.
    const nothing = await server.get();
    assert.equal(nothing.statusCode, 200);
    assert.deepEqual(body(nothing.text), { idle: true, running: false });

    const { job } = await startScrape(server);
    const answer = body((await server.get()).text);
    assert.equal(answer.job, job);
    assert.equal(answer.state, "running");
    assert.equal(answer.count, 0, "attached to the scrape that was just started");

    medal.release();
    await finishScrape(server, job);
  });
});

test("a second request for the same profile joins the scrape in progress", async () => {
  const medal = fakeMedal({ holdFromOffset: 0 });
  await withMedal(medal, async (server) => {
    const first = await startScrape(server);
    assert.equal(activeProfileJobCount(), 1, "one scrape is enough for one profile");

    const second = body((await server.post()).text);
    assert.equal(second.job, first.job, "it joined the scrape rather than starting a second one");
    assert.equal(activeProfileJobCount(), 1, "and still no second scrape was made");
    assert.equal(second.joined, true, "and the page was told the scrape isn't its own to cancel");

    medal.release();
    await finishScrape(server, first.job);
  });
});

test("DELETE stops the scrape and reports where it stopped", async () => {
  const medal = fakeMedal({ holdFromOffset: 0 });
  await withMedal(medal, async (server) => {
    const { job } = await startScrape(server);

    const report = await server.del(job);
    assert.equal(report.statusCode, 200);
    assert.deepEqual(body(report.text), { job, cancelled: true, clips: 0 });

    const answer = body((await server.get(job)).text);
    assert.equal(answer.state, "cancelled");
    assert.equal(answer.running, false, "a cancelled scrape is over, not paused");

    // The pages the scrape was parked on land after the cancel. They must not resurrect it.
    medal.release();
    await new Promise((resolve) => setTimeout(resolve, 30));
    const after = body((await server.get(job)).text);
    assert.equal(after.state, "cancelled", "a cancelled scrape stays cancelled");
    assert.equal(after.count, 0);
  });
});

test("a cancel mid-scrape reports the clips it had already read", async () => {
  const medal = fakeMedal({ holdFromOffset: 120 });
  await withMedal(medal, async (server) => {
    const { job } = await startScrape(server);
    await pollUntil(server, job, atLeast(120), "two pages", 0);

    const report = await server.del(job);
    assert.equal(body(report.text).clips, 120, "where it stopped is worth reporting");

    const answer = body((await server.get(job)).text);
    assert.equal(answer.state, "cancelled");
    assert.equal(answer.clips.length, 120, "and a page coming back later is given what was read");

    medal.release();
  });
});

test("DELETE of an unknown job is refused, and of a finished one says there was nothing to stop", async () => {
  await withMedal(fakeMedal(), async (server) => {
    assert.equal((await server.del("not-a-job")).statusCode, 400);
    assert.equal((await server.del("00000000-0000-0000-0000-000000000000")).statusCode, 404);

    const { job } = await startScrape(server);
    await finishScrape(server, job);

    const late = await server.del(job);
    assert.equal(late.statusCode, 200);
    assert.equal(body(late.text).cancelled, false, "the job is known, it's just already over");
  });
});

test("DELETE without a job id is refused rather than stopping whatever is running", async () => {
  const medal = fakeMedal({ holdFromOffset: 0 });
  await withMedal(medal, async (server) => {
    const { job } = await startScrape(server);
    assert.equal((await server.del("")).statusCode, 400, "a stale page must not stop another tab's fetch");
    medal.release();
    await finishScrape(server, job);
  });
});

test("GET for a malformed job id is refused", async () => {
  await withMedal(fakeMedal(), async (server) => {
    assert.equal((await server.get("not-a-job")).statusCode, 400);
    assert.equal((await server.get("00000000-0000-0000-0000-000000000000")).statusCode, 404);
  });
});

test("a link that isn't a profile is reported in the snapshot, not as a failed request", async () => {
  await withMedal(fakeMedal(), async (server) => {
    const { job } = await startScrape(server, "https://medal.tv/");
    const final = await finishScrape(server, job);
    assert.equal(final.state, "finished", "the scrape ended; it didn't break");
    assert.equal(final.error, "That isn't a profile link.");
    assert.deepEqual(final.clips, []);
  });
});

test("a POST with no url is refused before any scrape starts", async () => {
  await withMedal(fakeMedal(), async (server) => {
    const refused = await server.postRaw(JSON.stringify({}));
    assert.equal(refused.statusCode, 400);
    assert.match(refused.text, /url/);
  });
});
