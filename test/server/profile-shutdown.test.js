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
// is harmless to disk, but a page that polls a process that vanished mid-read would otherwise be
// told the scrape is still running forever, and a scrape accepted after the shutdown signal is one
// that gets killed before it can report anything.

const { handleProfile, handleProfileStatus } = await import("../../src/routes/profile.js");
const {
  activeProfileJobCount,
  findJob,
  resetProfileJobs,
  shutdownJobs,
  startProfileJob,
} = await import("../../src/jobs/profile-jobs.js");

const PROFILE = "https://medal.tv/u/example";
const PAGE_SIZE = 60; // must match src/medal/profile.js

const clipRecord = (i) => ({
  contentId: `clip-${i}`,
  poster: { displayName: "testuser" },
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
      return new Response('<html>{"profileId":"129050"}</html>', { status: 200 });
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
    const work = Promise.resolve(
      request.method === "POST" ? handleProfile(request, response) : handleProfileStatus(request, response, url),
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
    post: (url = PROFILE) => send("POST", "/profile", JSON.stringify({ url })),
    get: (job) => send("GET", `/profile${job ? `?job=${job}` : ""}`),
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

const body = (text) => JSON.parse(text);

const tick = () => new Promise((resolve) => setTimeout(resolve, 20));
async function until(condition, label) {
  for (let attempt = 0; attempt < 600; attempt++) {
    if (condition()) return;
    await tick();
  }
  throw new Error(`never got ${label}`);
}

test("shutdown stops a running scrape, reports it as cancelled, and refuses new ones", async () => {
  const medal = fakeMedal();
  const original = globalThis.fetch;
  globalThis.fetch = medal.handler;

  const server = await startServer();
  try {
    // Nothing is attached to the scrape — under polling nothing ever is — and that's the case the
    // old shutdown got wrong. With no connection to wait for, the process could exit mid-scrape.
    const started = body((await server.post()).text);
    await until(() => findJob(started.job)?.collected.length >= PAGE_SIZE, "the first page to land");

    // Deliberately not awaited yet: cancellation is cooperative, so shutdown can only finish once
    // the parked page comes back. That's the part worth pinning.
    let settled = false;
    const stopping = shutdownJobs().then(() => {
      settled = true;
    });

    // The flag flip is immediate, so the next poll is already told the truth: this scrape is over,
    // and it was stopped rather than completed.
    const during = body((await server.get(started.job)).text);
    assert.equal(during.job, started.job);
    assert.equal(during.state, "cancelled");
    assert.equal(during.running, false, "a stopped scrape must not look like it's still going");
    assert.equal(during.count, PAGE_SIZE, "where it stopped is worth reporting");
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
    assert.equal(findJob(started.job).state, "cancelled");

    // After the process has finished unwinding, a page still polling gets the same answer rather
    // than a 404 it would have to guess about.
    const after = body((await server.get(started.job)).text);
    assert.equal(after.state, "cancelled");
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
