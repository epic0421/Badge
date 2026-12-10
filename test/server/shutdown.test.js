import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";

// Shutdown gets its own file because `shuttingDown` in download-jobs.js is a module global that
// can't be reset: once shutdown has run, no further batch can start in this process. Everything
// that needs a live job therefore lives here, in order, and nothing else does.
//
// The behaviour under test is the one `docker stop` exercises. A batch belongs to the server, not
// to the request that started it, so closing the HTTP server says nothing about it — and exiting
// while a clip is between its last byte and its rename leaves a hidden `.badge-*.part` behind and a
// clip nobody was told about.

const OUT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "badge-shutdown-"));
process.env.OUTPUT_DIR = OUT_DIR;

const { handleDownload, handleDownloadStatus } = await import("../../src/routes/download.js");
const { shutdownJobs, startJob } = await import("../../src/jobs/download-jobs.js");

const CDN = "https://cdn.medal.tv/mediac";
const clipUrl = (id) => `${CDN}/${id}.mp4?auth=exp=1~hmac=abc`;
const clip = (over = {}) => ({ url: clipUrl("aaa"), name: "clip", date: "2024-05-01T12:00:00.000Z", size: 0, link: "", ...over });

const events = (text) => text.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));

/**
 * A CDN stub that answers the size probe but never delivers the clip, so a batch stays mid-write
 * until something cancels it. `fetches` counts the real clip requests, which is how a test tells
 * "still in flight" from "already finished".
 */
function stuckCdn() {
  let fetches = 0;
  return {
    fetches: () => fetches,
    handler: async (url, options) => {
      if (options?.headers?.range) return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
      fetches += 1;
      return new Response(
        new ReadableStream({
          pull() {
            return new Promise(() => {}); // never resolves, never closes
          },
        }),
        { status: 200 },
      );
    },
  };
}

async function startServer() {
  const server = http.createServer((request, response) => {
    const url = new URL(request.url, "http://localhost");
    const work = request.method === "POST" ? handleDownload(request, response) : handleDownloadStatus(request, response, url);
    work.catch((error) => {
      if (!response.headersSent) response.writeHead(500).end(String(error));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;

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
    postStream: (payload) => open("POST", "/download", JSON.stringify(payload)),
    getStream: (job) => open("GET", `/download${job ? `?job=${job}` : ""}`),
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

const tick = () => new Promise((resolve) => setTimeout(resolve, 30));
const partFiles = () =>
  fs
    .readdirSync(OUT_DIR)
    .flatMap((entry) => {
      const dir = path.join(OUT_DIR, entry);
      return fs.statSync(dir).isDirectory() ? fs.readdirSync(dir).map((f) => path.join(entry, f)) : [];
    })
    .filter((file) => file.includes(".badge-"));

test("shutdown cancels a running batch, cleans up after it, and refuses new ones", async () => {
  const cdn = stuckCdn();
  const original = globalThis.fetch;
  globalThis.fetch = cdn.handler;

  const server = await startServer();
  try {
    // No viewer: this is the case the old shutdown got wrong. With nobody attached there was
    // nothing to wait for, so the process could exit while a clip was mid-write.
    const running = watch(await server.postStream([clip({ name: "mid-write" })]));
    await running.until((line) => line.status === "start", "the clip to start");
    assert.equal(cdn.fetches(), 1, "the clip should be genuinely in flight");

    // A viewer that attaches before shutdown must still see a terminal line, not a stream that
    // simply stops — otherwise the page hangs on a progress bar for a batch that no longer exists.
    const viewer = watch(await server.getStream(running.lines[0].job));

    await shutdownJobs();

    const summary = await viewer.until((line) => line.status === "batch", "the summary line");
    assert.equal(summary.cancelled, true);
    assert.equal(summary.job, running.lines[0].job);

    // The batch's own stream ends too, and says the same thing.
    const own = await running.until((line) => line.status === "batch", "its own summary line");
    assert.equal(own.cancelled, true);

    // The temp file is gone: the abort has to be followed by the batch unwinding, not just by
    // asking it to stop.
    assert.deepEqual(partFiles(), [], "shutdown must wait for the temp file to be removed");
    assert.deepEqual(
      fs.readdirSync(OUT_DIR).flatMap((entry) => (fs.statSync(path.join(OUT_DIR, entry)).isDirectory() ? fs.readdirSync(path.join(OUT_DIR, entry)) : [])),
      [],
      "no clip was finished, so nothing should have been renamed into place",
    );
  } finally {
    globalThis.fetch = original;
    await server.close();
  }
});

test("a batch asked for during shutdown is refused rather than started and killed", () => {
  // `shutdownJobs` above has already run, which is the whole point of this file's ordering.
  assert.deepEqual(startJob([clip({ name: "too late" })], null), { ok: false, reason: "stopping" });
});
