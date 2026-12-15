import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

// Shutdown gets its own file because `shuttingDown` in add-jobs.js is a module global that can't be
// reset: once shutdown has run, no further fetch can start in this process. Everything that needs a
// live fetch therefore lives here, in order, and nothing else does.
//
// The behaviour under test is the one `docker stop` exercises. A fetch belongs to the server, not to
// the tab that started it, so closing the HTTP server says nothing about it — and exiting while one
// is between Medal pages is harmless to disk, but a tab that polls a process that vanished mid-read
// would otherwise be told the fetch is still running forever. And a fetch accepted after the shutdown
// signal is one that gets killed before it can report anything.
//
// Cancellation here is cooperative, so shutdown waits on the job's own promise rather than just
// flipping a flag. That's the part worth pinning: a shutdown that only set the flag would resolve
// while the job was still parked on a page, and the process would exit under it.
const STATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "badge-add-shutdown-"));
process.env.DATA_DIR = STATE_DIR;

const { handleAdd, handleAddStatus } = await import("../../src/routes/add.js");
const { activeAddJobCount, findJob, resetAddJobs, shutdownJobs, startAddJob } = await import("../../src/jobs/add-jobs.js");
const { queueStore } = await import("../../src/queue/store.js");
const { clearUrlCache } = await import("../../src/medal/url-cache.js");

const PROFILE = "https://medal.tv/u/exampleuser";
const PAGE_SIZE = 60; // must match src/medal/profile.js

const clipRecord = (i) => ({
  contentId: `clip-${i}`,
  poster: { displayName: "exampleuser" },
  contentTitle: `Clip ${i}`,
  category: { categoryId: 7, categoryName: "Rocket League" },
  created: Date.UTC(2024, 4, 1) - i * 60_000,
  contentUrl: `https://cdn.medal.tv/mediac/clip-${i}.mp4?auth=exp=9999999999~hmac=abc`,
  thumbnailUrl: `https://cdn.medal.tv/thumbs/clip-${i}.jpg`,
  contentShareUrl: `https://medal.tv/clips/clip-${i}`,
  requireLogin: false,
});

const json = (value) => new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });

/**
 * Stubs Medal so a fetch reads exactly one page and then parks on the next one, which is what
 * "genuinely mid-flight" means here. The parked page ignores the abort signal on purpose: it models a
 * request that has to run to completion before the job can notice it was cancelled, which is the case
 * `job-lifecycle` promises to wait for rather than abandon. `release()` lets it answer, which is how a
 * case can tell "shutdown only flipped the flag" from "shutdown waited for the read to come back".
 */
function fakeMedal() {
  const original = globalThis.fetch;
  let released = false;
  let releaseGate;
  const gate = new Promise((resolve) => (releaseGate = resolve));

  globalThis.fetch = async (href) => {
    const target = new URL(href);
    if (target.host === "cdn.medal.tv") {
      return new Response(new Uint8Array(1), { status: 206, headers: { "content-range": "bytes 0-0/2048", "content-length": "1" } });
    }
    if (target.pathname.startsWith("/u/")) return new Response('<html>{"profileId":"100000"}</html>', { status: 200 });
    if (target.pathname === "/api/users") return json({ auth: { userId: "999", key: "guest-key" } });
    if (target.pathname === "/api/content") {
      const offset = Number(target.searchParams.get("offset"));
      if (offset >= PAGE_SIZE && !released) await gate;
      const page = [];
      for (let i = offset; i < offset + PAGE_SIZE; i++) page.push(clipRecord(i));
      return json(page);
    }
    return new Response("nope", { status: 404 });
  };

  return {
    release: () => {
      released = true;
      releaseGate();
    },
    restore: () => {
      released = true;
      releaseGate();
      globalThis.fetch = original;
    },
  };
}

/**
 * A server whose only real routes are the two halves of `/add` a shutdown case needs, as server.js
 * wires them.
 */
async function startServer() {
  const server = http.createServer((request, response) => {
    const url = new URL(request.url, "http://localhost");
    const work = Promise.resolve(request.method === "POST" ? handleAdd(request, response) : handleAddStatus(request, response, url));
    work.catch((error) => {
      if (!response.headersSent) response.writeHead(500).end(String(error));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;

  const send = (method, path, body) =>
    new Promise((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port, method, path, headers: { host: `127.0.0.1:${port}` } }, (response) => {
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
    post: (links = [PROFILE]) => send("POST", "/add", JSON.stringify({ links })),
    get: (job) => send("GET", `/add${job ? `?job=${job}` : ""}`),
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

test("shutdown stops a running fetch, reports it as cancelled, and refuses new ones", async () => {
  resetAddJobs();
  queueStore.reset();
  clearUrlCache();
  const medal = fakeMedal();
  const server = await startServer();
  try {
    // Nothing is attached to the fetch — under polling nothing ever is — and that's the case a
    // connection-based shutdown gets wrong. With no connection to wait for, the process could exit
    // mid-read.
    const started = body((await server.post()).text);
    await until(() => queueStore.get().length >= PAGE_SIZE, "the first page to land");

    // Deliberately not awaited yet: cancellation is cooperative, so shutdown can only finish once the
    // parked page comes back. That's the part worth pinning.
    let settled = false;
    const stopping = shutdownJobs().then(() => {
      settled = true;
    });

    // The flag flip is immediate, so the next poll is already told the truth: this fetch is over, and
    // it was stopped rather than completed.
    const during = body((await server.get(started.job)).text);
    assert.equal(during.job, started.job);
    assert.equal(during.state, "cancelled");
    assert.equal(during.running, false, "a stopped fetch must not look like it's still going");
    await until(() => activeAddJobCount() === 0, "the fetch to be marked stopped");

    // ...and a fetch asked for now is refused rather than started and killed.
    const refused = await server.post();
    assert.equal(refused.statusCode, 503);
    assert.match(refused.text, /stopping/);
    assert.deepEqual(startAddJob(["https://medal.tv/u/other"]), { ok: false, reason: "stopping" });

    // The fetch is still parked on its page, so shutdown hasn't resolved yet. If it had, it would have
    // given up on the fetch instead of waiting for it to notice the cancel.
    await tick();
    assert.equal(settled, false, "shutdown must wait for the fetch to unwind, not just for the flag");

    medal.release();
    await stopping;
    assert.equal(settled, true);
    assert.equal(findJob(started.job).state, "cancelled");

    // After the process has finished unwinding, a tab still polling gets the same answer rather than a
    // 404 it would have to guess about.
    const after = body((await server.get(started.job)).text);
    assert.equal(after.state, "cancelled");
  } finally {
    medal.restore();
    await server.close();
    resetAddJobs();
    queueStore.reset();
  }
});

test("shutdown with nothing running returns immediately", async () => {
  // Second call is the idempotent one: a second SIGTERM must not restart a wait that's already been
  // paid for, and with no jobs left there's nothing to wait on either way.
  await shutdownJobs();
  assert.equal(activeAddJobCount(), 0);
});
