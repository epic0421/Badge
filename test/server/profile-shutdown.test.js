import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

// Same reason this is a separate file as `shutdown.test.js` is: `shuttingDown` in profile-jobs.js
// is a module global that can't be reset, so the file that trips it has to be the only one that
// uses that module. The scrape-side shutdown is a different code path from the batch-side one —
// cancellation here is cooperative, so it waits on the scrape's own promise instead of unwinding a
// stream — and it had no coverage at all.
//
// What's being pinned: a scrape belongs to the server, not to the tab that started it, so nothing
// about an HTTP connection ending says the scrape is finished. Exiting while one is between pages
// is harmless to disk, but a viewer left attached to a process that vanished mid-read gets a stream
// that simply stops, and a scrape accepted after the shutdown signal is one that gets killed before
// it can report anything.

const { handleProfile, handleProfileStatus } = await import("../../src/routes/profile.js");
const {
  activeProfileJobCount,
  findJob,
  resetProfileJobs,
  shutdownJobs,
  startProfileJob,
} = await import("../../src/jobs/profile-jobs.js");

const PROFILE = "https://medal.tv/u/exampleuser";
const PAGE_SIZE = 60; // must match src/medal/profile.js

const clipRecord = (i) => ({
  contentId: `clip-${i}`,
  poster: { displayName: "exampleuser" },
  contentTitle: `Clip ${i}`,
  category: { categoryId: 7, categoryName: "Rocket League" },
  created: Date.UTC(2024, 4, 1) - i * 60_000,
  contentUrl: `https://cdn.medal.tv/mediac/clip-${i}.mp4`,
  thumbnailUrl: `https://cdn.medal.tv/thumbs/clip-${i}.jpg`,
  contentShareUrl: `https://medal.tv/clips/clip-${i}`,
  requireLogin: false,
});

const jsonResponse = (value) =>
  new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });

/**
 * Stubs Medal so a scrape reads exactly one page and then parks on the next one, which is what
 * "genuinely mid-flight" means here. `release()` lets the parked page answer, which is how a test
 * can tell "shutdown only flipped the flag" from "shutdown waited for the scrape to come back".
 */
function fakeMedal() {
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
      if (offset >= PAGE_SIZE && !released) await gate;
      const page = [];
      for (let i = offset; i < offset + PAGE_SIZE; i++) page.push(clipRecord(i));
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

async function startServer() {
  const server = http.createServer((request, response) => {
    const url = new URL(request.url, "http://localhost");
    const work = request.method === "POST" ? handleProfile(request, response) : handleProfileStatus(request, response, url);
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
    getStream: (job) => open("GET", `/profile${job ? `?job=${job}` : ""}`),
    postStream: (url = PROFILE) => open("POST", "/profile", JSON.stringify({ url })),
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function watch(response) {
  const lines = [];
  const waiters = [];
  let ended = false;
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
  });
  return {
    lines,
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

const tick = () => new Promise((resolve) => setTimeout(resolve, 20));
async function until(condition, label) {
  for (let attempt = 0; attempt < 600; attempt++) {
    if (condition()) return;
    await tick();
  }
  throw new Error(`never got ${label}`);
}

test("shutdown stops a running scrape, tells its viewer, and refuses new ones", async () => {
  const medal = fakeMedal();
  const original = globalThis.fetch;
  globalThis.fetch = medal.handler;

  const server = await startServer();
  try {
    // No viewer on the starting stream: this is the case the old shutdown got wrong. With nobody
    // attached there was nothing to wait for, so the process could exit mid-scrape.
    const starter = watch(await server.postStream());
    const snapshot = await starter.until((line) => line.status === "snapshot", "a snapshot");
    await until(() => findJob(snapshot.job)?.collected.length >= PAGE_SIZE, "the first page to land");

    // A viewer that attaches before shutdown must still get a terminal line rather than a stream
    // that stops — otherwise the page sits on a spinner for a scrape that no longer exists.
    const viewer = watch(await server.getStream(snapshot.job));

    // Deliberately not awaited yet: cancellation is cooperative, so shutdown can only be finished
    // once the parked page comes back. That's the part worth pinning.
    let settled = false;
    const stopping = shutdownJobs().then(() => {
      settled = true;
    });

    // The flag flip is immediate, so the viewer is told straight away...
    const closing = await viewer.until((line) => line.status === "cancelled", "the cancelled line");
    assert.equal(closing.job, snapshot.job);
    assert.equal(closing.count, PAGE_SIZE, "where it stopped is worth reporting");
    await until(() => activeProfileJobCount() === 0, "the scrape to be marked stopped");

    // ...and a scrape asked for now is refused rather than started and killed.
    const refused = await server.post();
    assert.equal(refused.statusCode, 503);
    assert.match(refused.text, /stopping/);
    assert.deepEqual(startProfileJob("https://medal.tv/u/other"), { ok: false, reason: "stopping" });

    // The scrape is still parked on its page, so shutdown hasn't resolved yet. If it had, it would
    // have given up on the scrape instead of waiting for it to notice the cancel.
    await tick();
    assert.equal(settled, false, "shutdown must wait for the scrape to unwind, not just for the flag");

    medal.release();
    await stopping;
    assert.equal(settled, true);
    assert.equal(findJob(snapshot.job).state, "cancelled");
  } finally {
    medal.release();
    globalThis.fetch = original;
    await server.close();
    resetProfileJobs();
  }
});

test("shutdown with nothing running returns immediately", async () => {
  // Second call is the idempotent one: a second SIGTERM must not restart a wait that's already
  // been paid for, and with no jobs left there's nothing to wait on either way.
  await shutdownJobs();
  assert.equal(activeProfileJobCount(), 0);
});
