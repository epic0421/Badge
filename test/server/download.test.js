import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";

// Point the output folder at a throwaway directory before the route (and config) load, so the
// tests never touch the real ./downloads and can assert on exactly what landed on disk.
const OUT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "badge-download-"));
process.env.OUTPUT_DIR = OUT_DIR;

const { handleDownload, handleDownloadStatus } = await import("../../src/routes/download.js");

const CDN = "https://cdn.medal.tv/mediac";
const clipUrl = (id) => `${CDN}/${id}.mp4?auth=exp=1~hmac=abc`;

/**
 * Replaces globalThis.fetch with `handler(url)` and records every url asked for. A handler that
 * returns a Response is used verbatim; one that throws simulates a failed fetch.
 */
function stubCdn(handler) {
  const original = globalThis.fetch;
  const asked = [];
  globalThis.fetch = async (url, options) => {
    asked.push(String(url));
    return handler(String(url), options);
  };
  return { asked, restore: () => (globalThis.fetch = original) };
}

/** A 200 response whose body is `bytes`, optionally reporting a content-length. */
function videoResponse(bytes, { status = 200, contentLength } = {}) {
  const headers = {};
  if (contentLength !== undefined) headers["content-length"] = String(contentLength);
  return new Response(bytes, { status, headers });
}

/**
 * A 200 response that dribbles `chunks` out on later ticks, so the first read is genuinely
 * pending. This is what forces the CDN stream to register an abort listener on the caller's
 * signal — a look-alike signal without addEventListener fails here, exactly as it did against
 * the real (slow) CDN, whereas an instantly-resolved body hides the bug.
 */
function streamingResponse(chunks) {
  let i = 0;
  let closed = false;
  const stream = new ReadableStream({
    pull(controller) {
      return new Promise((resolve) =>
        setTimeout(() => {
          if (closed) return resolve();
          if (i < chunks.length) controller.enqueue(chunks[i++]);
          else {
            closed = true;
            controller.close();
          }
          resolve();
        }, 1),
      );
    },
    cancel() {
      closed = true;
    },
  });
  return new Response(stream, { status: 200 });
}

/** Runs handleDownload against a real socket, returning status, headers and the raw body. */
function callDownload(payload, tzOffset, contentType = "application/json") {
  return new Promise((resolve, reject) => {
    const server = http.createServer((request, response) => {
      handleDownload(request, response).catch(reject);
    });
    server.listen(0, "127.0.0.1", () => {
      const body = typeof payload === "string" ? payload : JSON.stringify(payload);
      const headers = { "content-type": contentType, "content-length": Buffer.byteLength(body) };
      if (tzOffset !== undefined) headers["x-badge-tz"] = String(tzOffset);
      const req = http.request(
        {
          host: "127.0.0.1",
          port: server.address().port,
          method: "POST",
          path: "/download",
          headers,
        },
        (response) => {
          let text = "";
          response.setEncoding("utf8");
          response.on("data", (chunk) => (text += chunk));
          response.on("end", () => {
            const { statusCode, headers } = response;
            server.close();
            resolve({ statusCode, headers, text });
          });
        },
      );
      req.on("error", (error) => {
        server.close();
        reject(error);
      });
      req.end(body);
    });
  });
}

const clip = (over = {}) => ({ url: clipUrl("aaa"), name: "clip", date: "2024-05-01T12:00:00.000Z", size: 0, link: "", ...over });

/** The single JSON answer a route gives. */
const body = (text) => JSON.parse(text);

/**
 * Runs a whole batch the way a page does: POST, then ask until the job says it has stopped.
 *
 * The POST only queues the work, so a test that wants the files on disk has to follow the batch
 * the same way the browser does. Polling is also what proves the point of the design — the answer
 * is complete on its own, so nothing is missed by asking on a timer.
 */
async function runBatch(payload, tzOffset) {
  const started = await callDownload(payload, tzOffset);
  assert.equal(started.statusCode, 202, `batch was refused: ${started.text}`);
  const job = body(started.text).job;

  for (let i = 0; i < 400; i += 1) {
    const answer = await callStatus(job);
    const snapshot = body(answer.text);
    if (!snapshot.running) return { started: body(started.text), snapshot };
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("batch never finished");
}

/** `GET /download?job=…` against a throwaway socket. */
function callStatus(job) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((request, response) => {
      handleDownloadStatus(request, response, new URL(request.url, "http://localhost")).catch(reject);
    });
    server.listen(0, "127.0.0.1", () => {
      const req = http.request(
        { host: "127.0.0.1", port: server.address().port, method: "GET", path: `/download?job=${job}` },
        (response) => {
          let text = "";
          response.setEncoding("utf8");
          response.on("data", (chunk) => (text += chunk));
          response.on("end", () => {
            server.close();
            resolve({ statusCode: response.statusCode, text });
          });
        },
      );
      req.on("error", (error) => {
        server.close();
        reject(error);
      });
      req.end();
    });
  });
}

function cleanup() {
  for (const entry of fs.readdirSync(OUT_DIR)) fs.rmSync(path.join(OUT_DIR, entry), { recursive: true, force: true });
}

/** The single dated subfolder a batch wrote into (each test runs one batch after cleanup). */
function batchDir() {
  const dirs = fs.readdirSync(OUT_DIR, { withFileTypes: true }).filter((e) => e.isDirectory());
  assert.equal(dirs.length, 1, `expected exactly one dated output folder, saw ${dirs.map((d) => d.name)}`);
  return path.join(OUT_DIR, dirs[0].name);
}

/** Path to a file inside the current batch's dated folder. */
const batchFile = (name) => path.join(batchDir(), name);

/** Sorted file names inside the current batch's dated folder. */
const batchFiles = () => fs.readdirSync(batchDir()).sort();

test("a valid batch is refused with 400 when no clips are selected", async () => {
  for (const payload of [[], {}, "nope", { clips: [] }]) {
    const { statusCode } = await callDownload(payload);
    assert.equal(statusCode, 400, `${JSON.stringify(payload)} should be refused`);
  }
});

test("a clip whose url is not an allowed Medal host is refused before any CDN call", async () => {
  const cdn = stubCdn(() => videoResponse(new Uint8Array([1])));
  try {
    const { statusCode, text } = await callDownload([clip({ url: "https://evil.example/x.mp4" })]);
    assert.equal(statusCode, 400);
    assert.match(text, /allowed/);
    assert.equal(cdn.asked.length, 0, "must not fetch a disallowed url");
  } finally {
    cdn.restore();
    cleanup();
  }
});

test("a successful download writes the file to disk and reports it in the snapshot", async () => {
  cleanup();
  const bytes = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
  const cdn = stubCdn(() => videoResponse(bytes));
  try {
    const { started, snapshot } = await runBatch([clip({ name: "my clip" })]);
    assert.match(started.job, /^[0-9a-f]{24}$/, "the POST names the batch it started");
    assert.deepEqual(
      { total: snapshot.total, done: snapshot.done, failed: snapshot.failed, running: snapshot.running },
      { total: 1, done: 1, failed: 0, running: false },
    );

    const written = fs.readFileSync(batchFile("my clip.mp4"));
    assert.deepEqual([...written], [...bytes]);
  } finally {
    cdn.restore();
    cleanup();
  }
});

test("the signal handed to the CDN is a real AbortSignal", async () => {
  cleanup();
  const bytes = new Uint8Array([1, 2, 3, 4, 5, 6]);
  let sawSignal;
  const cdn = stubCdn((url, options) => {
    if (url.includes("socialVideoUrl")) return videoResponse(bytes);
    sawSignal = options?.signal;
    // Stream the body out slowly so the reader actually registers an abort listener on the
    // signal; a fake signal would throw here instead of finishing.
    return streamingResponse([bytes.slice(0, 3), bytes.slice(3)]);
  });
  try {
    const { snapshot } = await runBatch([clip({ name: "streamed" })]);
    assert.ok(sawSignal, "the CDN fetch should receive a signal");
    assert.equal(typeof sawSignal.addEventListener, "function", "signal must be a real AbortSignal");
    assert.ok(sawSignal instanceof AbortSignal, "signal must be an AbortSignal");
    assert.equal(snapshot.done, 1, "streaming clip should finish");
    assert.deepEqual([...fs.readFileSync(batchFile("streamed.mp4"))], [...bytes]);
  } finally {
    cdn.restore();
    cleanup();
  }
});

test("the saved file's modified time is the clip's original date", async () => {
  cleanup();
  const cdn = stubCdn(() => videoResponse(new Uint8Array([9, 9, 9])));
  const date = "2019-03-04T05:06:07.000Z";
  try {
    await runBatch([clip({ name: "dated", date })]);
    const stat = fs.statSync(batchFile("dated.mp4"));
    assert.equal(stat.mtimeMs, new Date(date).getTime());
  } finally {
    cdn.restore();
    cleanup();
  }
});

test("duplicate titles get unique names instead of overwriting", async () => {
  cleanup();
  const cdn = stubCdn(() => videoResponse(new Uint8Array([1])));
  try {
    await runBatch([clip({ name: "same" }), clip({ name: "same" }), clip({ name: "same" })]);
    const names = batchFiles();
    assert.deepEqual(names, ["same.mp4", "same_1.mp4", "same_2.mp4"]);
  } finally {
    cdn.restore();
    cleanup();
  }
});

test("a batch is saved into one dated subfolder named for the fetch time", async () => {
  cleanup();
  const cdn = stubCdn(() => videoResponse(new Uint8Array([1])));
  try {
    const before = new Date();
    await runBatch([clip({ name: "a" }), clip({ name: "b" })]);
    const dated = fs.readdirSync(OUT_DIR);
    assert.equal(dated.length, 1, "one dated folder per batch");
    // YYYY-MM-DD_HH.MM.SS — the same shape as the default filename's date and time.
    assert.match(dated[0], /^\d{4}-\d{2}-\d{2}_\d{2}\.\d{2}\.\d{2}$/);
    // The stamp is the fetch time, not the clips' recorded dates (which are 2024 here).
    const [y, mo, d] = dated[0].slice(0, 10).split("-").map(Number);
    const stampDate = new Date(y, mo - 1, d);
    assert.equal(stampDate.getFullYear(), before.getFullYear());
    // Both clips of the batch share the one folder.
    assert.deepEqual(batchFiles(), ["a.mp4", "b.mp4"]);
  } finally {
    cdn.restore();
    cleanup();
  }
});

test("the folder stamp uses the client's UTC offset, not the server's zone", async () => {
  cleanup();
  const cdn = stubCdn(() => videoResponse(new Uint8Array([1])));
  try {
    // 480 == getTimezoneOffset() for UTC-8. The folder should be stamped with that user's wall
    // clock — 8h behind the UTC instant — regardless of the server's own zone.
    const offset = 480;
    const before = new Date();
    await runBatch([clip({ name: "a" })], offset);
    const after = new Date();

    const folder = fs.readdirSync(OUT_DIR)[0];
    assert.match(folder, /^\d{4}-\d{2}-\d{2}_\d{2}\.\d{2}\.\d{2}$/);

    // The stamp is read back as UTC, because fetchStamp emits UTC calendar fields once it has
    // shifted the instant onto the user's wall clock. Parsing it as a *local* instant would make
    // this assertion depend on the server's own TZ — which is exactly the coupling that let the
    // double-shift slip through when the container stopped running in UTC.
    const [y, mo, d] = folder.slice(0, 10).split("-").map(Number);
    const [h, mi, s] = folder.slice(11).split(".").map(Number);
    const stamped = Date.UTC(y, mo - 1, d, h, mi, s);
    const lower = before.getTime() - offset * 60_000 - 1000;
    const upper = after.getTime() - offset * 60_000 + 1000;
    assert.ok(stamped >= lower && stamped <= upper, `stamp ${folder} not shifted by ${offset}m`);
  } finally {
    cdn.restore();
    cleanup();
  }
});

test("a hostile name cannot escape the output folder", async () => {
  cleanup();
  const cdn = stubCdn(() => videoResponse(new Uint8Array([1])));
  try {
    await runBatch([clip({ name: "../../../../etc/pwned" })]);
    // Nothing should have been written outside the batch's dated folder, and the clip lands as a
    // bare basename inside it — the traversal dots must not carry through to the file name.
    assert.deepEqual(batchFiles(), ["pwned.mp4"]);
    // OUT_DIR holds only the dated folder we made; no stray file escaped to the top level.
    assert.ok(fs.readdirSync(OUT_DIR, { withFileTypes: true }).every((e) => e.isDirectory()));
  } finally {
    cdn.restore();
    cleanup();
  }
});

test("a clip that fails is reported and skipped; the batch continues", async () => {
  cleanup();
  const cdn = stubCdn((url) => {
    if (url.includes("bad")) throw new Error("CDN responded 403");
    return videoResponse(new Uint8Array([1, 2]));
  });
  try {
    const { snapshot } = await runBatch([
      clip({ name: "good1", url: clipUrl("good1") }),
      clip({ name: "bad", url: clipUrl("bad") }),
      clip({ name: "good2", url: clipUrl("good2") }),
    ]);
    assert.deepEqual(
      { total: snapshot.total, done: snapshot.done, failed: snapshot.failed, running: snapshot.running },
      { total: 3, done: 2, failed: 1, running: false },
      "one dead clip costs the batch one clip, not the batch",
    );
    assert.ok(fs.existsSync(batchFile("good1.mp4")));
    assert.ok(fs.existsSync(batchFile("good2.mp4")));
    assert.ok(!fs.existsSync(batchFile("bad.mp4")));
  } finally {
    cdn.restore();
    cleanup();
  }
});

test("a stale url is retried once against the authoritative clip endpoint", async () => {
  cleanup();
  const bytes = new Uint8Array([4, 5, 6]);
  let first = true;
  const cdn = stubCdn((url) => {
    // First attempt on the page url fails; the /socialVideoUrl re-resolve returns a fresh url,
    // and the retry on that fresh url succeeds.
    if (url.includes("socialVideoUrl")) {
      return new Response(null, { status: 307, headers: { location: clipUrl("fresh") } });
    }
    if (url.includes("stale") && first) {
      first = false;
      throw new Error("CDN responded 403");
    }
    return videoResponse(bytes);
  });
  try {
    const { snapshot } = await runBatch([
      clip({ name: "recovered", url: clipUrl("stale"), link: "https://medal.tv/clips/stale" }),
    ]);
    assert.equal(snapshot.done, 1, "the clip should recover and finish");
    assert.ok(fs.existsSync(batchFile("recovered.mp4")));
  } finally {
    cdn.restore();
    cleanup();
  }
});

test("a clip the page never resolved is looked up here, not refused for the whole batch", async () => {
  cleanup();
  const bytes = new Uint8Array([7, 7, 7]);
  const cdn = stubCdn((url) => {
    // The disguised clip arrives with url: "". The batch's own lookup is the socialVideoUrl
    // redirect, so the stub hands back a fresh url there and serves the file on that url.
    if (url.includes("socialVideoUrl")) {
      return new Response(null, { status: 307, headers: { location: clipUrl("resolved") } });
    }
    return videoResponse(bytes);
  });
  try {
    const { started, snapshot } = await runBatch([
      clip({ name: "unresolved", url: "", link: "https://medal.tv/clips/aaa" }),
      clip({ name: "known", url: clipUrl("known") }),
    ]);
    // Before, one empty url answered the whole request with a 400 and wrote nothing at all.
    assert.equal(started.total, 2, `batch was refused: ${JSON.stringify(started)}`);
    assert.deepEqual(batchFiles(), ["known.mp4", "unresolved.mp4"]);
    assert.deepEqual([...fs.readFileSync(batchFile("unresolved.mp4"))], [...bytes]);
    assert.equal(snapshot.done, 2);
  } finally {
    cdn.restore();
    cleanup();
  }
});

test("a batch never files itself into a dated folder that already exists", async () => {
  const cdn = stubCdn(() => videoResponse(new Uint8Array([1])));
  try {
    // Two batches started in the same second used to share one folder, and the second renamed
    // straight over the first's file. Pre-creating the folder for the second about to run makes
    // the collision deterministic: the batch has to step past it to `<stamp>_1`.
    for (let attempt = 0; attempt < 6; attempt++) {
      cleanup();
      const stamp = localStamp(new Date());
      fs.mkdirSync(path.join(OUT_DIR, stamp), { recursive: true });

      await runBatch([clip({ name: "a" })]);

      const landed = fs
        .readdirSync(OUT_DIR, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && fs.existsSync(path.join(OUT_DIR, entry.name, "a.mp4")))
        .map((entry) => entry.name);
      assert.equal(landed.length, 1, `expected the batch's file in exactly one folder, saw ${landed}`);

      if (landed[0] === stamp) {
        assert.fail(`batch wrote into the folder ${stamp} that was already there`);
      }
      // The clock ticked over first, so nothing collided; try again until a batch really does
      // find its second taken.
      if (landed[0] === `${stamp}_1`) return;
    }
    assert.fail("never got a batch whose dated folder was already taken — clock moved too fast to tell");
  } finally {
    cdn.restore();
    cleanup();
  }
});

/** Mirrors the server's folder stamp: local wall-clock time, dots between the time parts. */
function localStamp(date) {
  const p = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())}_${p(date.getHours())}.${p(date.getMinutes())}.${p(date.getSeconds())}`;
}

test("the legacy data=<json> form body is refused", async () => {
  // The encoding used to be accepted, which is exactly why it's gone: a form post is the one
  // cross-site request another website can send without a CORS preflight.
  cleanup();
  const cdn = stubCdn(() => videoResponse(new Uint8Array([1])));
  try {
    const body = `data=${encodeURIComponent(JSON.stringify([clip({ name: "form" })]))}`;
    const result = await callDownload(body, undefined, "application/x-www-form-urlencoded");
    assert.equal(result.statusCode, 400);
    assert.equal(cdn.asked.length, 0, "a refused body must not reach the CDN");
  } finally {
    cdn.restore();
    cleanup();
  }
});
