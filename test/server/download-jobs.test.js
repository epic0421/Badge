import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";

// A save now belongs to the server, not to the request that started it, so these tests are about
// the conversation around the work: who can attach to a job, what they're told when they arrive
// late, and what happens when a viewer goes away mid-batch. The downloading itself is covered by
// download.test.js.
//
// One worker, so a two-clip batch really does queue its second clip behind its first — otherwise
// "what's in flight right now" is a race rather than something a test can assert on.
process.env.SAVE_CONCURRENCY = "1";

const OUT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "badge-jobs-"));
process.env.OUTPUT_DIR = OUT_DIR;

const { handleDownload, handleDownloadStatus, handleDownloadCancel } = await import("../../src/routes/download.js");

const CDN = "https://cdn.medal.tv/mediac";
const clipUrl = (id) => `${CDN}/${id}.mp4?auth=exp=1~hmac=abc`;

/**
 * One server for a test, so a POST and the GET that follows it share the module's job store.
 * Every test must drain its batch before finishing (await the POST's response): the store is
 * module-global, and a job left running would make the next test's POST answer 409.
 */
async function startServer() {
  const server = http.createServer((request, response) => {
    const url = new URL(request.url, "http://localhost");
    const work =
      request.method === "POST"
        ? handleDownload(request, response)
        : request.method === "DELETE"
          ? handleDownloadCancel(request, response, url)
          : handleDownloadStatus(request, response, url);
    work.catch((error) => {
      if (!response.headersSent) response.writeHead(500).end(String(error));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;

  /** Sends a request and waits for the whole response body. */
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

  /** Sends a request and hands back the live response, so a test can read it while the job runs. */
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
    post: (payload) => send("POST", "/download", JSON.stringify(payload)),
    get: (job) => send("GET", `/download${job ? `?job=${job}` : ""}`),
    del: (job) => send("DELETE", `/download?job=${job}`),
    postStream: (payload) => open("POST", "/download", JSON.stringify(payload)),
    getStream: (job) => open("GET", `/download${job ? `?job=${job}` : ""}`),
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

/**
 * A CDN stub that answers the size probe straight away but holds the real fetch open until
 * `release()`. That's how a test keeps a batch genuinely mid-flight: the job is waiting on the
 * CDN, so anything attached to it is attached to a job that is really still running.
 *
 * The probe is answered immediately because it's a range request the writer cancels without
 * reading — holding *it* open would stall the job before it ever started.
 */
function gateCdn(bytes = new Uint8Array([1, 2, 3])) {
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  let released = false;

  return {
    handler: async (url, options) => {
      if (options?.headers?.range) return new Response(bytes, { status: 200 });
      if (released) return new Response(bytes, { status: 200 });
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

const videoCdn = (bytes = new Uint8Array([1, 2, 3])) => async () => new Response(bytes, { status: 200 });

const clip = (over = {}) => ({ url: clipUrl("aaa"), name: "clip", date: "2024-05-01T12:00:00.000Z", size: 0, link: "", ...over });

const events = (text) => text.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));

/**
 * Watches a live response, keeping every line it has seen and letting a test wait for one that
 * matches. Reading a stream a line at a time by hand means juggling the leftover of a chunk that
 * carried two lines, so the buffering lives here once.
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
    /** Every line, once the stream closes. */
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

const cleanup = () => {
  for (const entry of fs.readdirSync(OUT_DIR)) fs.rmSync(path.join(OUT_DIR, entry), { recursive: true, force: true });
};

/** The single dated subfolder a batch wrote into (each test runs one batch after cleanup). */
function batchDir() {
  const dirs = fs.readdirSync(OUT_DIR, { withFileTypes: true }).filter((e) => e.isDirectory());
  assert.equal(dirs.length, 1, `expected exactly one dated output folder, saw ${dirs.map((d) => d.name)}`);
  return path.join(OUT_DIR, dirs[0].name);
}

/** Path to a file inside the current batch's dated folder. */
const batchFile = (name) => path.join(batchDir(), name);

/** Runs `body` with a server and CDN stub in place, leaving no job and no file behind. */
async function withCdn(cdn, body) {
  const server = await startServer();
  cleanup();
  const original = globalThis.fetch;
  globalThis.fetch = cdn;
  try {
    return await body(server);
  } finally {
    globalThis.fetch = original;
    await server.close();
    cleanup();
  }
}

test("a stream opens with a snapshot naming the job, and closes on a batch summary", async () => {
  await withCdn(videoCdn(), async (server) => {
    const result = await server.post([clip({ name: "one" })]);
    assert.equal(result.statusCode, 200);
    assert.match(result.headers["content-type"], /application\/x-ndjson/);
    assert.equal(result.headers["x-accel-buffering"], "no");

    const lines = events(result.text);
    assert.equal(lines[0].status, "snapshot");
    assert.match(lines[0].job, /^[0-9a-f]{24}$/);
    assert.equal(lines[0].total, 1);
    assert.equal(lines[0].running, true);

    const summary = lines.at(-1);
    assert.equal(summary.status, "batch");
    assert.equal(summary.job, lines[0].job);
    assert.deepEqual(
      { ok: summary.ok, failed: summary.failed, cancelled: summary.cancelled },
      { ok: 1, failed: 0, cancelled: false },
    );
    assert.ok(fs.existsSync(batchFile("one.mp4")));
  });
});

test("a second batch is refused with 409 while one is running", async () => {
  const gate = gateCdn();
  await withCdn(gate.handler, async (server) => {
    const running = watch(await server.postStream([clip({ name: "first" })]));
    await running.until((line) => line.status === "start", "the clip to start");

    const refused = await server.post([clip({ name: "second" })]);
    assert.equal(refused.statusCode, 409);
    assert.match(refused.text, /GET \/download/);

    gate.release();
    await running.until((line) => line.status === "batch", "its own summary line");
  });
});

test("GET with no job attaches to the batch that's running", async () => {
  const gate = gateCdn();
  await withCdn(gate.handler, async (server) => {
    // Attached to the starting stream first: its snapshot is the proof the job is registered, so
    // the bare `GET /download` below can't arrive before there's anything to attach to.
    const starter = watch(await server.postStream([clip({ name: "running" })]));
    await starter.until((line) => line.status === "snapshot", "the starting snapshot");

    const viewer = watch(await server.getStream());
    const snapshot = await viewer.until((line) => line.status === "snapshot", "a snapshot");
    assert.equal(snapshot.total, 1);
    assert.equal(snapshot.running, true);

    gate.release();
    await viewer.until((line) => line.status === "batch", "the summary line");
  });
});

test("GET ?job= replays a finished job's snapshot and summary, then closes", async () => {
  await withCdn(videoCdn(), async (server) => {
    const started = await server.post([clip({ name: "finished" })]);
    const jobId = events(started.text)[0].job;

    const late = await server.get(jobId);
    assert.equal(late.statusCode, 200);
    const lines = events(late.text);
    assert.equal(lines[0].status, "snapshot");
    assert.equal(lines[0].running, false, "a finished job must not look like it's still going");
    assert.equal(lines[0].done, 1);
    assert.deepEqual(lines.at(-1), { status: "batch", job: jobId, ok: 1, failed: 0, cancelled: false });
  });
});

test("GET for an unknown or malformed job id is refused", async () => {
  await withCdn(videoCdn(), async (server) => {
    assert.equal((await server.get("000000000000000000000000")).statusCode, 404);
    assert.equal((await server.get("not-a-job")).statusCode, 400);
  });
});

test("DELETE stops the batch and reports the counts", async () => {
  const gate = gateCdn();
  await withCdn(gate.handler, async (server) => {
    const starter = watch(await server.postStream([clip({ name: "stopped" })]));
    await starter.until((line) => line.status === "snapshot", "the starting snapshot");

    const viewer = watch(await server.getStream());
    const jobId = (await viewer.until((line) => line.status === "snapshot", "a snapshot")).job;

    const cancelled = await server.del(jobId);
    assert.equal(cancelled.statusCode, 200);
    const report = JSON.parse(cancelled.text);
    assert.equal(report.job, jobId);
    assert.equal(report.cancelled, true);
    assert.equal(report.total, 1);

    gate.release();
    const summary = await viewer.until((line) => line.status === "batch", "the summary line");
    assert.equal(summary.cancelled, true);
    assert.equal(summary.failed, 0, "a clip stopped by a cancel is not a failed clip");
    assert.ok(!fs.existsSync(batchFile("stopped.mp4")), "a cancelled clip must not land on disk");
  });
});

test("DELETE of an unknown job is refused, and of a finished one says it's over", async () => {
  await withCdn(videoCdn(), async (server) => {
    assert.equal((await server.del("not-a-job")).statusCode, 400);
    assert.equal((await server.del("000000000000000000000000")).statusCode, 404);

    const started = await server.post([clip({ name: "already" })]);
    const jobId = events(started.text)[0].job;
    const late = await server.del(jobId);
    assert.equal(late.statusCode, 200);
    assert.equal(JSON.parse(late.text).cancelled, false, "nothing to cancel, but the job is known");
  });
});

test("a viewer that goes away mid-batch does not stop the job", async () => {
  // This is the reload. The connection drops, the batch carries on, and the file lands anyway.
  const gate = gateCdn(new Uint8Array([7, 7, 7]));
  await withCdn(gate.handler, async (server) => {
    // The starting stream is watched rather than fired-and-forgotten so the batch is known to be
    // registered before the second viewer attaches — and it's also the viewer that has to survive
    // the other one's departure, which is the thing being asserted.
    const starter = watch(await server.postStream([clip({ name: "survivor" })]));
    await starter.until((line) => line.status === "start", "the clip to start");

    const viewer = await server.getStream();
    await new Promise((resolve) => viewer.once("data", resolve));
    viewer.destroy(); // the tab going away

    gate.release();
    const lines = await starter.done;
    assert.ok(lines.some((line) => line.status === "done"), "the clip should finish with its viewer gone");
    assert.ok(fs.existsSync(batchFile("survivor.mp4")));
  });
});

test("a viewer attaching mid-batch is seeded with the counts so far", async () => {
  // One worker, so the second clip is genuinely queued behind the first: the snapshot can be
  // asserted exactly rather than raced.
  const gate = gateCdn();
  await withCdn(gate.handler, async (server) => {
    // Watching the starting stream rather than firing a bare GET after a sleep is what makes this
    // deterministic: the `start` line is the proof the first clip is in flight, so the second
    // viewer is attaching at a moment that has actually been reached. A fixed pause here was a
    // race — under load the batch hadn't got past its mkdir yet, and the snapshot came back with
    // nothing active.
    const starter = watch(
      await server.postStream([
        clip({ name: "first", url: clipUrl("first") }),
        clip({ name: "second", url: clipUrl("second") }),
      ]),
    );
    await starter.until((line) => line.status === "start", "the first clip to start");

    const early = watch(await server.getStream());
    const opening = await early.until((line) => line.status === "snapshot", "a snapshot");
    assert.equal(opening.total, 2);
    assert.equal(opening.done, 0);
    assert.equal(opening.active.length, 1, "the clip being fetched should be listed as active");
    assert.equal(opening.active[0].index, 0);

    gate.release();
    const summary = await early.until((line) => line.status === "batch", "the summary line");
    assert.equal(summary.ok, 2);
  });
});

test("the snapshot carries the batch's own cards, so a late viewer can draw them", async () => {
  const gate = gateCdn();
  await withCdn(gate.handler, async (server) => {
    const starter = watch(
      await server.postStream([
        clip({ name: "first", title: "My first clip", game: "minecraft", username: "TestUser", thumbnail: "https://cdn.medal.tv/t/1.png", link: "https://medal.tv/games/minecraft/clips/aaa", date: "2024-05-01T12:00:00.000Z", size: 43637588 }),
        clip({ name: "second", title: "My second clip", url: clipUrl("bbb") }),
      ]),
    );
    const snapshot = await starter.until((line) => line.status === "snapshot", "the starting snapshot");

    // One card per clip, in the order the batch was asked for, each naming the file it will be
    // saved as. This is the list a second tab rebuilds its grid from, so it has to be complete.
    assert.equal(snapshot.clips.length, 2);
    assert.deepEqual(
      snapshot.clips.map((card) => ({ index: card.index, file: card.file, title: card.title })),
      [
        { index: 0, file: "first.mp4", title: "My first clip" },
        { index: 1, file: "second.mp4", title: "My second clip" },
      ],
    );

    const first = snapshot.clips[0];
    assert.equal(first.game, "minecraft");
    assert.equal(first.username, "TestUser");
    assert.equal(first.thumbnail, "https://cdn.medal.tv/t/1.png");
    assert.equal(first.link, "https://medal.tv/games/minecraft/clips/aaa");
    // The date comes back as the page sent it. It's rendered through `new Date()`, and narrowing it
    // to a number here would blank the date on every mirrored card.
    assert.equal(first.date, "2024-05-01T12:00:00.000Z");
    assert.equal(first.size, 43637588);
    assert.ok(first.url.startsWith(CDN), "the video link has to come back or sizes can't be re-probed");

    gate.release();
    await starter.until((line) => line.status === "batch", "the summary line");
  });
});

test("a snapshot card never carries more than its own fields", async () => {
  await withCdn(videoCdn(), async (server) => {
    const result = await server.post([
      clip({ name: "odd", title: "x".repeat(900), thumbnail: "javascript:alert(1)", date: { evil: true }, size: -5, extra: "not asked for" }),
    ]);
    const [card] = events(result.text)[0].clips;

    assert.deepEqual(
      Object.keys(card).sort(),
      ["date", "file", "game", "index", "link", "name", "size", "thumbnail", "title", "url", "username"],
      "a card is a fixed shape, not the stored clip echoed back",
    );
    assert.equal(card.title.length, 500, "an absurd title is trimmed rather than streamed to every viewer");
    assert.equal(card.thumbnail, "javascript:alert(1)", "the page refuses a non-http thumbnail itself");
    assert.equal(card.date, null, "a date that isn't a string or number is dropped, not forwarded");
    assert.equal(card.size, 0);
    assert.equal(card.extra, undefined);
  });
});

test("a title too long for the filesystem still saves", async () => {
  // 200 Japanese characters is 600 bytes, well over the 255-byte limit on a path component. The
  // clip is streamed to a temp file and renamed at the end, so an over-long name loses a clip that
  // had already finished downloading.
  const title = "あ".repeat(200);
  await withCdn(videoCdn(), async (server) => {
    const result = await server.post([clip({ name: title })]);
    assert.equal(result.statusCode, 200);

    const saved = fs.readdirSync(batchDir());
    assert.equal(saved.length, 1);
    assert.ok(Buffer.byteLength(saved[0], "utf8") <= 255, `${Buffer.byteLength(saved[0], "utf8")} bytes`);
    assert.match(saved[0], /^あ+\.mp4$/);
  });
});
