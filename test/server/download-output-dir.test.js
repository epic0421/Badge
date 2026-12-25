import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";

// What happens when a batch can't make its dated output folder.
//
// It used to fall back to writing into OUTPUT_DIR itself. That fallback could never rescue
// anything — the same permissions that block the `mkdir` block the flat write too — but it did
// manage to hide the failure, and `fs.rename` overwrites without complaint, so a batch that landed
// there quietly replaced the previous batch's identically-named clips. A batch that can't file
// itself now fails loudly instead, and names the reason.
//
// OUTPUT_DIR is pointed *through* a regular file, so no subfolder can be made inside it and `mkdir`
// fails with ENOTDIR for any user. A read-only folder would exercise the same path, but root
// ignores permissions, so that version would pass or fail depending on who ran the suite.

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "badge-baddir-"));
const BLOCKER = path.join(ROOT, "not-a-folder");
fs.writeFileSync(BLOCKER, "a file where a folder needs to be");
process.env.OUTPUT_DIR = path.join(BLOCKER, "downloads");
// A throwaway data folder, so the batch reads a settings file of its own rather than the developer's.
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "badge-baddir-data-"));

const { handleDownload, handleDownloadStatus } = await import("../../src/routes/download.js");
// The queue the batch reads its cards out of — the page sends links now, so a test has to put the
// clips in the queue before it can ask for them.
const { queueStore } = await import("../../src/queue/store.js");

const clipUrl = "https://cdn.medal.tv/mediac/aaa.mp4?auth=exp=1~hmac=abc";
/** Queues a clip and hands back its link, which is all a batch is asked for. */
const clip = (over = {}) => {
  const card = { url: clipUrl, title: "clip", date: "2024-05-01T12:00:00.000Z", size: 0, ...over };
  card.link = card.link || `https://medal.tv/clips/${card.title}`;
  queueStore.addClips([card]);
  return card.link;
};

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
    close: () => new Promise((resolve) => server.close(resolve)),
    post: (payload) => send("POST", "/download", JSON.stringify(payload)),
    get: (job) => send("GET", `/download?job=${job}`),
  };
}

const body = (text) => JSON.parse(text);

test("a batch whose output folder can't be made fails the batch and says why", async () => {
  const server = await startServer();
  const original = globalThis.fetch;
  globalThis.fetch = async () => new Response(new Uint8Array([1, 2, 3]), { status: 200 });
  try {
    const started = await server.post([clip({ title: "one" }), clip({ title: "two" })]);
    assert.equal(started.statusCode, 202, "the batch is accepted; the failure is reported in its snapshot");
    const job = body(started.text).job;

    // The batch fails on its first `mkdir`, which happens on its own tick, so ask the way a page
    // does until the answer carries the verdict.
    let snapshot;
    for (let i = 0; i < 100 && !(snapshot && !snapshot.running); i += 1) {
      snapshot = body((await server.get(job)).text);
      if (snapshot.running) await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(snapshot.running, false, "a batch that can't file itself is over, not stuck");
    assert.equal(snapshot.done, 0);
    assert.equal(snapshot.failed, 2, "no clip was saved, so none of them succeeded");
    assert.equal(snapshot.cancelled, false);
    assert.match(String(snapshot.error), /Could not create the output folder/, "the snapshot must name the reason");
    assert.deepEqual(snapshot.active, [], "a batch that never ran must not pretend to have started a clip");
    assert.equal(queueStore.get().filter((card) => card.failed).length, 2, "every clip must remain visibly failed and retryable");
    assert.ok(queueStore.get().every((card) => card.failedMessage.includes("Could not create the output folder")), "the queue must carry the batch-level reason");
  } finally {
    globalThis.fetch = original;
    await server.close();
  }
});
