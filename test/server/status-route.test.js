import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

// A save is announced by the job store and heard by the browser through the `/status` route.
// Nothing else in the suite imports server.js or router.js, so without a test like this a broken
// import in this file would leave the whole suite green while the server failed to boot at all —
// an ESM named import of a missing export is a link-time error, and only shows up at startup.
//
// The channel's own behaviour (opening frame, keepalive, dropping hung-up sockets) is covered by
// status-channel.test.js. What's covered here is the wiring: route → channel → job store.

// A save writes to disk, so point the output folder at a throwaway directory before the route and
// config load. One worker keeps the batch in flight long enough to observe the bell.
process.env.SAVE_CONCURRENCY = "1";
const OUT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "badge-status-"));
process.env.OUTPUT_DIR = OUT_DIR;

const { handleStatus } = await import("../../src/routes/status.js");
const { statusChannel, startJob } = await import("../../src/jobs/download-jobs.js");

/**
 * One server answering only `GET /status`. The channel is module-global, so every test must hang up
 * its clients before finishing — otherwise the next test's client count is off.
 */
async function startServer() {
  const server = http.createServer((request, response) => {
    handleStatus(request, response);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;

  /** Opens `GET /status` and hands back the live response; the caller hangs it up. */
  const open = () =>
    new Promise((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port, method: "GET", path: "/status" }, resolve);
      req.on("error", reject);
      req.end();
    });

  return { open, close: () => new Promise((resolve) => server.close(resolve)) };
}

/**
 * Watches a status stream, keeping every `data:` frame it has seen and letting a test wait for the
 * nth one. Comment lines (`: keepalive`) are skipped, exactly as EventSource skips them.
 */
function watch(response) {
  const frames = [];
  const waiters = [];
  response.setEncoding("utf8");
  let pending = "";
  response.on("data", (chunk) => {
    pending += chunk;
    const parts = pending.split("\n");
    pending = parts.pop();
    for (const line of parts) {
      if (!line.startsWith("data:")) continue;
      frames.push(JSON.parse(line.replace(/^data:\s*/, "")));
      for (const check of waiters.splice(0)) check();
    }
  });

  return {
    frames,
    /** Resolves with the frame at `index`, once it arrives. */
    at(index, label = `frame ${index}`) {
      return new Promise((resolve, reject) => {
        const check = () => {
          if (frames.length > index) return resolve(frames[index]);
          if (response.writableEnded) return reject(new Error(`stream ended before ${label}`));
          waiters.push(check);
        };
        check();
      });
    },
  };
}

const cleanup = () => {
  for (const entry of fs.readdirSync(OUT_DIR)) fs.rmSync(path.join(OUT_DIR, entry), { recursive: true, force: true });
};

/** A CDN stub that holds the video fetch open until `release()`, so a batch is really mid-flight. */
function gateCdn() {
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  let released = false;
  return {
    fetch: async (url, options) => {
      const bytes = new Uint8Array([1, 2, 3]);
      if (options?.headers?.range || released) return new Response(bytes, { status: 200 });
      return new Response(
        new ReadableStream({
          async pull(controller) {
            await gate;
            controller.enqueue(bytes);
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

const clip = { url: "https://cdn.medal.tv/mediac/aaa.mp4?auth=x", name: "clip", date: "2024-05-01T12:00:00.000Z", size: 0, link: "" };

test("GET /status opens with the current state and stays open", async () => {
  const server = await startServer();
  try {
    const response = await server.open();
    const client = watch(response);
    const opening = await client.at(0);

    assert.equal(response.statusCode, 200);
    assert.match(response.headers["content-type"], /^text\/event-stream/);
    // A cached or buffered doorbell is the opposite of the point, so both are refused outright.
    assert.equal(response.headers["cache-control"], "no-store");
    assert.equal(response.headers["x-accel-buffering"], "no");
    assert.deepEqual(opening, { running: false }, "nothing is running, and the page is told so at once");

    // The stream must still be open a tick later — an endpoint that answered and closed would make
    // every page reconnect forever rather than wait for the next save.
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(response.destroyed, false);
    assert.equal(statusChannel.clientCount(), 1);

    response.destroy();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(statusChannel.clientCount(), 0, "a hung-up page must not stay on the channel");
  } finally {
    statusChannel.reset();
    await server.close();
  }
});

test("a save started after a page connects rings that page", async () => {
  const gate = gateCdn();
  const original = globalThis.fetch;
  globalThis.fetch = gate.fetch;
  const server = await startServer();
  cleanup();
  try {
    const response = await server.open();
    const client = watch(response);
    await client.at(0);

    // The bell is rung by the job store, not by the route, so this is the wiring between them: a
    // page that was already open and idle has to hear about a batch it knew nothing about.
    const started = startJob([clip], 0);
    assert.equal(started.ok, true);

    assert.deepEqual(await client.at(1, "the save opening"), { running: true });

    gate.release();
    await started.job.settled;
    assert.deepEqual(await client.at(2, "the save closing"), { running: false });

    response.destroy();
  } finally {
    globalThis.fetch = original;
    statusChannel.reset();
    await server.close();
    cleanup();
  }
});
