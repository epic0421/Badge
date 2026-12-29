import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

// "Clear queue" empties the grid the batch is working through, so it has to stop the batch too — for
// the same reason it stops a fetch, which is already spelled out in the DELETE branch of
// ../src/routes/queue.js: every clip still to be fetched is a clip whose card no longer exists.
//
// It matters because of where the save keeps its books. The batch drives itself from the work list it
// was handed at the start, so emptying the queue doesn't slow it down; but each saved clip is recorded
// by moving *its queue card* into the done list (see `markSaved` in ../src/queue/store.js), and a card
// that has been cleared is not there to move. So a batch that outlives a clear writes files nobody is
// told about: the page counts them ("Saved 7 clips"), the folder holds them, and "Download again" has
// no row to reach them with.
//
// It's reachable from the page, though only briefly: the clear button is disabled while *this* tab
// is saving, and an idle sibling picks the batch up from its 5-second job watch and disables its
// own — but that watch is a poll, so between a Download press and the next tick the sibling's
// button is still live. A scripted client never asks at all.
//
// One worker, so a three-clip batch really does park its second clip behind its first and the clear
// lands on a batch that is genuinely mid-flight.
process.env.SAVE_CONCURRENCY = "1";

const OUT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "badge-clear-save-"));
process.env.OUTPUT_DIR = OUT_DIR;
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "badge-clear-save-data-"));

const { handleQueue } = await import("../../src/routes/queue.js");
const { handleDownload } = await import("../../src/routes/download.js");
const { runningJob, startJob, cancelJob } = await import("../../src/jobs/download-jobs.js");
const { queueStore } = await import("../../src/queue/store.js");

const clipUrl = (id) => `https://cdn.medal.tv/mediac/${id}.mp4?auth=exp=1~hmac=abc`;
const BYTES = new Uint8Array([1, 2, 3, 4]);

/**
 * One server holding both routes, as server.js wires them. The interesting pair is a DELETE /queue
 * arriving while a batch this server started is still running.
 */
async function startServer() {
  const server = http.createServer((request, response) => {
    const url = new URL(request.url, "http://localhost");
    const work = url.pathname === "/queue" ? handleQueue(request, response) : handleDownload(request, response);
    work.catch((error) => {
      if (!response.headersSent) response.writeHead(500).end(String(error));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;

  const send = (method, pathname, body) =>
    new Promise((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port, method, path: pathname }, (response) => {
        let text = "";
        response.setEncoding("utf8");
        response.on("data", (chunk) => (text += chunk));
        response.on("end", () => resolve({ status: response.statusCode, json: text ? JSON.parse(text) : null }));
      });
      req.on("error", reject);
      if (body !== undefined) {
        req.setHeader("content-type", "application/json");
        req.end(body);
      } else req.end();
    });

  return {
    clear: () => send("DELETE", "/queue"),
    startBatch: (links) => send("POST", "/download", JSON.stringify(links)),
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

/**
 * A CDN that answers the first `open` file fetches outright and holds every one after them open until
 * `release()`. That's how a test stands a batch up mid-flight with a known number of clips already on
 * disk: the size probe is a range request the writer cancels unread, so it is always answered at once.
 */
function gatedCdn(open) {
  let bodies = 0;
  let released = false;
  let release;
  const gate = new Promise((resolve) => (release = resolve));

  return {
    handler: async (url, options) => {
      if (options?.headers?.range) return new Response(BYTES, { status: 200 });
      bodies += 1;
      if (bodies <= open || released) return new Response(BYTES, { status: 200 });
      return new Response(
        new ReadableStream({
          async pull(controller) {
            await gate;
            controller.enqueue(BYTES);
            controller.close();
          },
        }),
        { status: 200 },
      );
    },
    release: () => {
      released = true;
      release();
    },
  };
}

/** Queues a card the way a fetch would and hands back the link a batch is asked for. */
let nextClipId = 0;
function clip(title = "clip") {
  const id = `s${(nextClipId += 1)}`;
  queueStore.addClips([{ link: `https://medal.tv/clips/${id}`, title, url: clipUrl(id), date: "2024-05-01T12:00:00.000Z" }]);
  return `https://medal.tv/clips/${id}`;
}

function useCdn(cdn) {
  const original = globalThis.fetch;
  globalThis.fetch = cdn.handler;
  return () => {
    cdn.release();
    globalThis.fetch = original;
  };
}

async function waitFor(condition, label) {
  for (let attempt = 0; attempt < 500; attempt++) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw new Error(`never got ${label}`);
}

test("clearing the queue stops a running batch, and the clips already on disk keep their record", async () => {
  const cdn = gatedCdn(1);
  const restore = useCdn(cdn);
  const server = await startServer();
  try {
    const links = [clip("first"), clip("second"), clip("third")];
    const started = await server.startBatch(links);
    assert.equal(started.status, 202, "the batch was accepted");

    // One clip is on disk and in the record; the batch is parked on the second.
    await waitFor(() => queueStore.getDone().length === 1, "the first clip to be saved");
    const job = runningJob();
    assert.ok(job, "and the batch is still running");

    const cleared = await server.clear();
    assert.equal(cleared.status, 200);
    assert.deepEqual(cleared.json.clips, [], "the clear empties the grid");
    assert.equal(queueStore.getDone().length, 1, "and leaves the record it already earned alone");

    // The parked clip comes back after the clear. This is the whole point of the case: a batch that
    // carries on writing into a grid that no longer exists lands files whose cards are gone, so
    // `markSaved` finds nothing to move and the done list never hears about them.
    cdn.release();
    await job.settled;
    await waitFor(() => runningJob() === null, "the batch to come home");

    assert.equal(job.status, "cancelled", "the clear stopped the batch");
    assert.equal(queueStore.getDone().length, 1, "nothing was written into the empty grid after the clear");
    assert.equal(job.done, 1, "and the page's count agrees with the record");
  } finally {
    restore();
    await server.close();
    queueStore.reset();
  }
});

test("a batch started after the clear is untouched", async () => {
  const cdn = gatedCdn(3);
  const restore = useCdn(cdn);
  const server = await startServer();
  try {
    clip("queued");
    const cleared = await server.clear();
    assert.equal(cleared.status, 200);

    // A clear that happened before a batch says nothing about that batch.
    const fresh = clip("fresh");
    const started = await server.startBatch([fresh]);
    assert.equal(started.status, 202);
    await waitFor(() => queueStore.getDone().length === 1, "the fresh batch to save its clip");
    // Waited for, not asserted straight off. A clip is recorded the moment its file lands, but the job
    // closes its books a beat later — so asking whether it has finished in the same breath as asking
    // whether the clip arrived asks the question inside that gap, and on a loaded runner the gap wins.
    // The case above waits for the batch to come home before it asks anything of it; this one has to.
    await waitFor(() => runningJob() === null, "the fresh batch to finish");
    assert.equal(runningJob(), null, "and finish, untouched by the clear that came first");
  } finally {
    restore();
    await server.close();
    queueStore.reset();
  }
});

test("clearing during the final rename leaves no unrecorded file", async () => {
  for (const entry of fs.readdirSync(OUT_DIR)) fs.rmSync(path.join(OUT_DIR, entry), { recursive: true, force: true });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => options?.headers?.range
    ? new Response(new Uint8Array([1]), { status: 200 })
    : new Response(new Uint8Array([1, 2, 3, 4]), { status: 200, headers: { "content-length": "4" } });
  const originalRename = fs.promises.rename;
  let markRename;
  const renamed = new Promise((resolve) => { markRename = resolve; });
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  fs.promises.rename = async (...args) => {
    markRename();
    await gate;
    return originalRename(...args);
  };
  try {
    const link = clip("race");
    const [card] = queueStore.downloadCards([link]).cards;
    const started = startJob([card], null);
    assert.equal(started.ok, true);
    const { job } = started;
    await renamed;
    cancelJob(job, { discard: true });
    queueStore.clearQueue();
    release();
    await job.settled;
    assert.equal(job.done, 0, "the cleared batch must not count an unrecorded file as saved");
    assert.equal(queueStore.getDone().length, 0);
    assert.deepEqual(fs.readdirSync(OUT_DIR), [], "the final file must be removed");
  } finally {
    release();
    globalThis.fetch = originalFetch;
    fs.promises.rename = originalRename;
    queueStore.reset();
    for (const entry of fs.readdirSync(OUT_DIR)) fs.rmSync(path.join(OUT_DIR, entry), { recursive: true, force: true });
  }
});
