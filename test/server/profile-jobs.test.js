import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

// A profile read now belongs to the server, not to the request that started it, so these tests are
// about the conversation around the scrape: what a viewer is told as pages land, what it's given
// when it arrives halfway through (the reload), and what happens when a viewer goes away mid-read.
// The Medal walking itself is covered by the guest-session tests; here Medal is a stub.

const { handleProfile, handleProfileStatus, handleProfileCancel } = await import("../../src/routes/profile.js");
const { activeProfileJobCount, findJob, resetProfileJobs } = await import("../../src/jobs/profile-jobs.js");

const PROFILE = "https://medal.tv/u/exampleuser";
const PAGE_SIZE = 60; // must match src/medal/profile.js
const TOTAL = 180; // three full pages, then an empty one that ends the walk

/**
 * A clip record in the shape Medal's content API sends. The dates are deliberately scrambled
 * against the feed order — `i * 37` steps through every residue mod 180, so all dates differ and
 * none of them arrive in order — which is what makes "the result line is the sorted list" an
 * assertion rather than a tautology.
 */
function clipRecord(i) {
  return {
    contentId: `clip-${i}`,
    poster: { displayName: "exampleuser" },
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
 * mid-flight, so a viewer attaching to it is attaching to a scrape that is really still running,
 * and so a snapshot can be asserted at an exact count rather than raced.
 */
function fakeMedal({ holdFromOffset = Infinity } = {}) {
  let releaseGate;
  const gate = new Promise((resolve) => (releaseGate = resolve));
  let released = false;

  const handler = async (url) => {
    const target = new URL(url);

    if (target.pathname.startsWith("/u/")) {
      return new Response('<html>{"profileId":"100000"}</html>', { status: 200 });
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
 * One server per test, so a POST and the GET that follows it share the module's job store. The
 * store is module-global, so each test drains its scrape and resets the store on the way out.
 */
async function startServer() {
  const server = http.createServer((request, response) => {
    const url = new URL(request.url, "http://localhost");
    const work =
      request.method === "POST"
        ? handleProfile(request, response)
        : request.method === "DELETE"
          ? handleProfileCancel(request, response, url)
          : handleProfileStatus(request, response, url);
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

  /** Sends a request and hands back the live response, so a test can read it while the scrape runs. */
  const open = (method, path, body) =>
    new Promise((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port, method, path }, resolve);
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
    get: (job) => send("GET", `/profile${job ? `?job=${job}` : ""}`),
    del: (job) => send("DELETE", `/profile?job=${job}`),
    /** Starts a scrape and hands back its live stream, so a test can watch it fill. */
    postStream: (url = PROFILE) => open("POST", "/profile", JSON.stringify({ url })),
    getStream: (job) => open("GET", `/profile${job ? `?job=${job}` : ""}`),
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

const events = (text) => text.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));

/**
 * Watches a live response, keeping every line it has seen, letting a test wait for one that
 * matches, and resolving `done` with every line once the stream closes. The line buffering lives
 * here once rather than in every test.
 */
function watch(response) {
  const lines = [];
  const waiters = [];
  let ended = false;
  let settleDone;
  const done = new Promise((resolve) => (settleDone = resolve));

  response.setEncoding("utf8");
  let pending = "";
  response.on("data", (chunk) => {
    pending += chunk;
    const parts = pending.split("\n");
    pending = parts.pop();
    for (const line of parts) {
      if (!line.trim()) continue;
      lines.push(JSON.parse(line));
      for (const wake of waiters.splice(0)) wake();
    }
  });
  response.on("end", () => {
    ended = true;
    for (const wake of waiters.splice(0)) wake();
    settleDone(lines);
  });

  return {
    lines,
    done,
    /** Resolves with the first line matching `predicate`, or rejects if the stream ends first. */
    until(predicate, label = "matching line") {
      return new Promise((resolve, reject) => {
        const check = () => {
          const found = lines.find(predicate);
          if (found) return resolve(found);
          if (ended) return reject(new Error(`stream ended after ${lines.length} line(s), wanted ${label}`));
          waiters.push(check);
        };
        check();
      });
    },
  };
}

/** Polls the job until the scrape has folded in `count` clips — the point a snapshot can be asserted exactly. */
async function collected(jobId, count) {
  for (let attempt = 0; attempt < 600; attempt++) {
    const job = findJob(jobId);
    if (job && job.collected.length >= count) return job;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`scrape ${jobId} never reached ${count} collected clips`);
}

/** Waits until the scrape has reached a terminal state, for the cases where nobody is attached. */
async function settled(jobId) {
  for (let attempt = 0; attempt < 600; attempt++) {
    const job = findJob(jobId);
    if (job && job.state !== "running") return job;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`scrape ${jobId} never settled`);
}

/** Runs `body` with a server and a stubbed Medal in place, leaving no job and no scrape behind. */
async function withMedal(medal, body) {
  const server = await startServer();
  const original = globalThis.fetch;
  globalThis.fetch = medal.handler;
  try {
    return await body(server);
  } finally {
    globalThis.fetch = original;
    medal.release();
    await server.close();
    resetProfileJobs();
  }
}

/** Starts a scrape and waits for its opening snapshot, which is where the job id first appears. */
async function startScrape(server, url = PROFILE) {
  const response = await server.postStream(url);
  const viewer = watch(response);
  const snapshot = await viewer.until((line) => line.status === "snapshot", "a snapshot");
  return { viewer, response, job: snapshot.job, snapshot };
}

test("a scrape streams each page as it's read and closes with the whole profile", async () => {
  // Parked on its first page so the second viewer below is guaranteed to catch the scrape while
  // it's still running, rather than racing it.
  const medal = fakeMedal({ holdFromOffset: 0 });
  await withMedal(medal, async (server) => {
    const { viewer, response, job } = await startScrape(server);
    assert.match(response.headers["content-type"], /application\/x-ndjson/);
    assert.equal(response.headers["x-accel-buffering"], "no", "a proxy must not hold the progress lines back");
    // A second viewer of the same scrape, to prove the stream isn't tied to the request that started it.
    const other = watch(await server.getStream());
    const joined = await other.until((line) => line.status === "snapshot", "a snapshot");
    assert.equal(joined.job, job, "the second viewer was attached to the same scrape");
    // `joined` is only ever sent to a viewer that joined a scrape mid-flight, and only so it knows
    // the job isn't its own to cancel. A viewer that attached by id didn't ask for the scrape at
    // all, so it gets no flag rather than a `false` it would have to interpret.
    assert.equal("joined" in joined, false, "a plain GET isn't told it joined anything");
    medal.release();

    const lines = await viewer.done;
    await other.done;

    const jobId = lines[0].job;
    assert.match(jobId, /^[0-9a-f-]{36}$/);

    assert.deepEqual(lines[0], {
      status: "snapshot",
      job: jobId,
      url: PROFILE,
      state: "running",
      count: 0,
      clips: [],
      // This request started the scrape, so the page may cancel it when it goes away.
      joined: false,
    });

    const progress = lines.filter((line) => line.status === "progress");
    assert.equal(progress.length, TOTAL / PAGE_SIZE, "one progress line per page of clips");
    assert.deepEqual(
      progress.map((line) => line.count),
      [60, 120, 180],
      "`count` is the total the page pushed the scrape to",
    );
    assert.deepEqual(
      progress.map((line) => line.newClips.length),
      [60, 60, 60],
      "`newClips` is only what just arrived, never the whole pile again",
    );
    assert.ok(progress.every((line) => line.job === jobId));
    assert.equal(
      new Set(progress.flatMap((line) => line.newClips.map((clip) => clip.link))).size,
      TOTAL,
      "across the whole stream, no clip is reported twice",
    );

    const closing = lines.at(-1);
    assert.equal(closing.status, "result");
    assert.equal(closing.job, jobId);
    assert.equal(closing.username, "exampleuser");
    assert.equal(closing.error, "");
    assert.equal(closing.note, "", "a profile read to its end has nothing to apologise for");
    assert.equal(closing.clips.length, TOTAL, "the result carries the whole list, not just the last page");
    assert.equal(new Set(closing.clips.map((clip) => clip.link)).size, TOTAL);

    assert.equal(other.lines.at(-1).status, "result", "the second viewer of the same scrape hears it too");
  });
});

test("the result line is newest-first even though the pages arrived in feed order", async () => {
  await withMedal(fakeMedal(), async (server) => {
    const { viewer } = await startScrape(server);
    const lines = await viewer.done;
    const finished = lines.at(-1).clips.map((clip) => clip.date);

    assert.deepEqual([...finished].sort().reverse(), finished, "the finished list must read newest-first");
    // The feed order really was different, otherwise the assertion above would prove nothing.
    const arrival = lines
      .filter((line) => line.status === "progress")
      .flatMap((line) => line.newClips.map((clip) => clip.date));
    assert.notDeepEqual(arrival, finished);
  });
});

test("a page that comes back mid-scrape is redrawn from a snapshot of everything read so far", async () => {
  // This is the reload. Two pages have landed, the scrape is parked on the third, and a page that
  // never saw the first two arrives and has to be brought up to date in one line.
  const medal = fakeMedal({ holdFromOffset: 120 });
  await withMedal(medal, async (server) => {
    const first = await startScrape(server);
    await collected(first.job, 120);

    const late = watch(await server.getStream(first.job));
    const snapshot = await late.until((line) => line.status === "snapshot", "a snapshot");
    assert.equal(snapshot.job, first.job, "the same scrape, not a second one for the same profile");
    assert.deepEqual(
      { state: snapshot.state, url: snapshot.url, count: snapshot.count },
      { state: "running", url: PROFILE, count: 120 },
    );
    assert.equal(snapshot.clips.length, 120, "everything read so far, in one line");
    assert.deepEqual(
      snapshot.clips.map((clip) => clip.link),
      first.viewer.lines
        .filter((line) => line.status === "progress")
        .flatMap((line) => line.newClips.map((clip) => clip.link)),
      "the snapshot is exactly what the first viewer was fed page by page",
    );

    medal.release();
    const closing = await late.until((line) => line.status === "result", "the result line");
    assert.equal(closing.clips.length, TOTAL);
    // Only what landed after it attached arrives as progress — the snapshot covered the rest.
    assert.deepEqual(
      late.lines.filter((line) => line.status === "progress").map((line) => line.count),
      [180],
    );
    await first.viewer.done;
  });
});

test("a viewer that goes away mid-scrape does not stop the scrape", async () => {
  // The tab closing. Nothing is left attached, and the scrape still reads the whole profile.
  const medal = fakeMedal({ holdFromOffset: 60 });
  await withMedal(medal, async (server) => {
    const { job } = await startScrape(server);
    await collected(job, 60);

    const viewer = await server.getStream(job);
    await new Promise((resolve) => viewer.once("data", resolve));
    viewer.destroy(); // the tab going away

    medal.release();
    const finished = await settled(job);
    assert.equal(finished.state, "finished");
    assert.equal(finished.collected.length, TOTAL, "the scrape finished with its viewer gone");
    assert.equal(finished.result.clips.length, TOTAL);
  });
});

test("GET ?job= replays the closing line to a page that comes back after the scrape ended", async () => {
  await withMedal(fakeMedal(), async (server) => {
    const { viewer } = await startScrape(server);
    const jobId = (await viewer.done)[0].job;

    const late = await server.get(jobId);
    assert.equal(late.statusCode, 200);
    const lines = events(late.text);
    assert.equal(lines.length, 2, "snapshot, result, then the stream closes");
    assert.equal(lines[0].status, "snapshot");
    assert.equal(lines[0].state, "finished", "a finished scrape must not look like it's still going");
    assert.deepEqual(lines[0].clips, [], "its clips come on the result line, not serialised twice");
    assert.equal(lines[1].status, "result");
    assert.equal(lines[1].job, jobId);
    assert.equal(lines[1].clips.length, TOTAL);
  });
});

test("GET with no job attaches to the scrape that's running, and 404s when there isn't one", async () => {
  const medal = fakeMedal({ holdFromOffset: 0 });
  await withMedal(medal, async (server) => {
    assert.equal((await server.get()).statusCode, 404, "nothing is running yet");

    const started = watch(await server.postStream());
    const viewer = watch(await server.getStream());
    const snapshot = await viewer.until((line) => line.status === "snapshot", "a snapshot");
    assert.equal(snapshot.state, "running");
    assert.equal(snapshot.count, 0, "attached to the scrape that was just started");

    medal.release();
    await Promise.all([viewer.done, started.done]);
  });
});

test("a second request for the same profile joins the scrape in progress", async () => {
  const medal = fakeMedal({ holdFromOffset: 0 });
  await withMedal(medal, async (server) => {
    const first = await startScrape(server);
    assert.equal(activeProfileJobCount(), 1, "one scrape is enough for one profile");

    const second = watch(await server.postStream());
    const joined = await second.until((line) => line.status === "snapshot", "a snapshot");
    assert.equal(joined.job, first.job, "it joined the scrape rather than starting a second one");
    assert.equal(activeProfileJobCount(), 1, "and still no second scrape was made");
    assert.equal(joined.joined, true, "and the page was told the scrape isn't its own to cancel");
    medal.release();
    await Promise.all([first.viewer.done, second.done]);
  });
});

test("DELETE stops the scrape and ends the stream with a cancelled line", async () => {
  const medal = fakeMedal({ holdFromOffset: 0 });
  await withMedal(medal, async (server) => {
    const { viewer, job } = await startScrape(server);

    const report = await server.del(job);
    assert.equal(report.statusCode, 200);
    assert.deepEqual(JSON.parse(report.text), { job, cancelled: true, clips: 0 });

    const closing = await viewer.until((line) => line.status === "cancelled", "the cancelled line");
    assert.deepEqual(closing, { status: "cancelled", job, count: 0 });

    // The pages the scrape was parked on land after the cancel. They must not resurrect it.
    medal.release();
    assert.deepEqual(
      (await viewer.done).map((line) => line.status),
      ["snapshot", "cancelled"],
    );
  });
});

test("a cancel mid-scrape reports the clips it had already read", async () => {
  const medal = fakeMedal({ holdFromOffset: 120 });
  await withMedal(medal, async (server) => {
    const { viewer, job } = await startScrape(server);
    await collected(job, 120);

    const report = await server.del(job);
    assert.equal(JSON.parse(report.text).clips, 120, "where it stopped is worth reporting");

    const closing = await viewer.until((line) => line.status === "cancelled", "the cancelled line");
    assert.equal(closing.count, 120);
    medal.release();
    await viewer.done;
  });
});

test("DELETE of an unknown job is refused, and of a finished one says there was nothing to stop", async () => {
  await withMedal(fakeMedal(), async (server) => {
    assert.equal((await server.del("not-a-job")).statusCode, 400);
    assert.equal((await server.del("00000000-0000-0000-0000-000000000000")).statusCode, 404);

    const { viewer } = await startScrape(server);
    const jobId = (await viewer.done)[0].job;
    const late = await server.del(jobId);
    assert.equal(late.statusCode, 200);
    assert.equal(JSON.parse(late.text).cancelled, false, "the job is known, it's just already over");
  });
});

test("GET for a malformed job id is refused", async () => {
  await withMedal(fakeMedal(), async (server) => {
    assert.equal((await server.get("not-a-job")).statusCode, 400);
    assert.equal((await server.get("00000000-0000-0000-0000-000000000000")).statusCode, 404);
  });
});

test("a link that isn't a profile is reported on the result line, not as a broken stream", async () => {
  await withMedal(fakeMedal(), async (server) => {
    const { viewer } = await startScrape(server, "https://medal.tv/");
    const lines = await viewer.done;
    assert.equal(lines[0].status, "snapshot");
    assert.equal(lines.at(-1).status, "result");
    assert.equal(lines.at(-1).error, "That isn't a profile link.");
    assert.deepEqual(lines.at(-1).clips, []);
  });
});

test("a POST with no url is refused before any scrape starts", async () => {
  await withMedal(fakeMedal(), async (server) => {
    const refused = await server.postRaw(JSON.stringify({}));
    assert.equal(refused.statusCode, 400);
    assert.match(refused.text, /url/);
  });
});
