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
//
// Under polling, "told about" means the snapshot a page gets afterwards: a batch the server killed
// has to answer `cancelled: true, running: false` rather than looking like it's still going, or the
// page sits on a frozen progress bar for a batch that no longer exists.

const OUT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "badge-shutdown-"));
process.env.OUTPUT_DIR = OUT_DIR;

const { handleDownload, handleDownloadStatus } = await import("../../src/routes/download.js");
const { shutdownJobs, startJob } = await import("../../src/jobs/download-jobs.js");
// The queue the route reads its cards out of — a page sends links now, so a test has to queue the
// clip before it can ask for it.
const { queueStore } = await import("../../src/queue/store.js");

const CDN = "https://cdn.medal.tv/mediac";
const clipUrl = (id) => `${CDN}/${id}.mp4?auth=exp=1~hmac=abc`;
/** Queues a clip and hands back its link, which is all a batch is asked for. */
const clip = (over = {}) => {
  const card = { url: clipUrl("aaa"), title: "clip", date: "2024-05-01T12:00:00.000Z", size: 0, ...over };
  card.link = card.link || `https://medal.tv/clips/${card.title}`;
  queueStore.addClips([card]);
  return card.link;
};

const body = (text) => JSON.parse(text);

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
    const work = Promise.resolve(
      request.method === "POST" ? handleDownload(request, response) : handleDownloadStatus(request, response, url),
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
    post: (payload) => send("POST", "/download", JSON.stringify(payload)),
    get: (job) => send("GET", `/download${job ? `?job=${job}` : ""}`),
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 30));
async function until(condition, label) {
  for (let attempt = 0; attempt < 600; attempt++) {
    if (condition()) return;
    await tick();
  }
  throw new Error(`never got ${label}`);
}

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
    // Nothing is attached to the batch — under polling nothing ever is — and that's exactly the
    // case the old shutdown got wrong. With no connection to wait for, the process could exit while
    // a clip was mid-write.
    const started = body((await server.post([clip({ title: "mid-write" })])).text);
    assert.equal(started.running, true);
    await until(() => cdn.fetches() === 1, "the clip to be in flight");

    await shutdownJobs();

    // A page that asks afterwards is told the truth rather than being left on a bar that never
    // moves: the batch is over, and it was cancelled rather than completed.
    const after = body((await server.get(started.job)).text);
    assert.deepEqual(
      { job: after.job, cancelled: after.cancelled, running: after.running, done: after.done },
      { job: started.job, cancelled: true, running: false, done: 0 },
    );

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

test("a batch asked for during shutdown is refused rather than started and killed", async () => {
  // `shutdownJobs` above has already run, which is the whole point of this file's ordering.
  assert.deepEqual(startJob([{ link: "https://medal.tv/clips/too-late", url: clipUrl("aaa") }], null), { ok: false, reason: "stopping" });

  // And the route says so in a way the page can show, rather than starting a batch that dies.
  const refusedServer = await startServer();
  try {
    const refused = await refusedServer.post([clip({ title: "too-late" })]);
    assert.equal(refused.statusCode, 503);
    assert.match(refused.text, /stopping/);
  } finally {
    await refusedServer.close();
  }
});
