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
// Same for the data folder: the filename settings are the one thing the server writes to disk, and
// a batch reads them when it starts, so these tests need a settings file of their own rather than
// the developer's real one.
const SETTINGS_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "badge-download-data-"));
process.env.DATA_DIR = SETTINGS_DIR;

const { handleDownload, handleDownloadStatus, MAX_BODY_BYTES } = await import("../../src/routes/download.js");
const { queueStore, MAX_CARDS } = await import("../../src/queue/store.js");
const { filenameSettings } = await import("../../src/settings/filename-settings.js");
const { zonedParts } = await import("../../shared/timezone.js");
const { clipIdFrom } = await import("../../shared/medal-links.js");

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

/**
 * Runs handleDownload against a real socket, returning status, headers and the raw body.
 *
 * `timeZone` is the value of the `x-badge-tz` header — an IANA zone name, or undefined to send no
 * header at all (which means "use the server's own zone").
 */
function callDownload(payload, timeZone, contentType = "application/json") {
  return new Promise((resolve, reject) => {
    const server = http.createServer((request, response) => {
      handleDownload(request, response).catch(reject);
    });
    server.listen(0, "127.0.0.1", () => {
      const body = typeof payload === "string" ? payload : JSON.stringify(payload);
      const headers = { "content-type": contentType, "content-length": Buffer.byteLength(body) };
      if (timeZone !== undefined) headers["x-badge-tz"] = String(timeZone);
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

/**
 * Queues a clip the way a profile fetch would, and hands back its link — which is all a batch is
 * asked for now. The page sends links; the server reads the card back out of its own queue, so a
 * test that wants a clip called "a" queues a card titled "a" and asks for it by link.
 *
 * A call gets its own clip id unless the test names one with `id`, because the queue keys on the id:
 * three cards sharing a link are one card, and the tests that want three clips of the same title need
 * three clips.
 */
let nextClipId = 0;
function clip(over = {}) {
  const { id, ...rest } = over;
  const own = id ?? `c${(nextClipId += 1)}`;
  const card = { url: clipUrl(own), title: "clip", game: "", username: "", date: "2024-05-01T12:00:00.000Z", size: 0, ...rest };
  card.link = card.link || `https://medal.tv/clips/${own}`;
  queueStore.addClips([card]);
  return card.link;
}

/**
 * The template these tests name files with: the title on its own.
 *
 * Set once, at the top of the file, so every assertion below is about one part rather than about how
 * five parts join up — that's shared/filename.test.js's job. It's written through the real store, so
 * it lands in this test's own throwaway settings file and the batch reads it the same way a real
 * batch does.
 */
const TITLE_ONLY = { order: ["game", "username", "title", "date", "time"], enabled: ["title"], dateFormat: "iso" };
filenameSettings.set(TITLE_ONLY);

/** The single JSON answer a route gives. */
const body = (text) => JSON.parse(text);

/**
 * Runs a whole batch the way a page does: POST, then ask until the job says it has stopped.
 *
 * The POST only queues the work, so a test that wants the files on disk has to follow the batch
 * the same way the browser does. Polling is also what proves the point of the design — the answer
 * is complete on its own, so nothing is missed by asking on a timer.
 */
async function runBatch(payload, timeZone) {
  const started = await callDownload(payload, timeZone);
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
  // The queue is the module singleton, and every clip these tests ask for is queued in it — so it has
  // to go back to empty, or a later test's batch would find an earlier test's cards in the done list.
  queueStore.reset();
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
  for (const payload of [[], {}, { clips: [] }]) {
    const { statusCode, text } = await callDownload(payload);
    assert.equal(statusCode, 400, `${JSON.stringify(payload)} should be refused`);
    assert.match(text, /No clips selected/);
  }
});

test("an oversized body is refused with 413, not 400", async () => {
  // Every other route answers an over-cap body with 413 — the router maps `BodyTooLargeError` to it,
  // and the two routes that catch it themselves send it. `/download` caught it and said 400, which
  // tells a scripted client "fix the request" when the truth is "send less", and it's the one status
  // a client can act on without parsing the sentence.
  const { statusCode, text } = await callDownload("x".repeat(MAX_BODY_BYTES + 1));
  assert.equal(statusCode, 413);
  assert.match(text, /too large/);
});

test("a body that isn't JSON is refused as bad JSON, not as an empty selection", async () => {
  // The two used to answer the same sentence, because the shared JSON reader returns null for both
  // and the route read that null as "no clips". A caller that sent `nope` was told to select clips.
  for (const payload of ["nope", "{", '[{"url":']) {
    const { statusCode, text } = await callDownload(payload);
    assert.equal(statusCode, 400, `${JSON.stringify(payload)} should be refused`);
    assert.match(text, /not valid JSON/);
  }
});

test("a batch entry that isn't a link is refused with 400, not 500", async () => {
  // `null` used to reach the filename builder and throw on it, which answered 500 with a sentence
  // about reading `username` of null. A malformed body is the caller's mistake and has to say so, and
  // it has to say so with the position, so a scripted client can find the entry it got wrong.
  for (const entry of [null, 5, { link: "https://medal.tv/clips/aaa", username: 5 }]) {
    const { statusCode, text } = await callDownload([clip(), entry]);
    assert.equal(statusCode, 400, `${JSON.stringify(entry)} should be refused`);
    assert.match(text, /Clip 2 of this batch isn't a link/, "the entry's position is named too");
  }
});

test("a link without a clip id is refused before a batch starts", async () => {
  cleanup();
  const link = "https://medal.tv/clip";
  queueStore.addClips([{ link, url: clipUrl("no-id"), title: "no id" }]);
  const cdn = stubCdn(() => videoResponse(new Uint8Array([1])));
  try {
    const { statusCode, text } = await callDownload([link]);
    assert.equal(statusCode, 400);
    assert.match(text, /isn't a Medal clip link/);
    assert.equal(cdn.asked.length, 0, "an invalid batch must not start fetching");
    assert.equal(queueStore.get().length, 1, "the invalid request leaves the queue alone");
  } finally {
    cdn.restore();
    cleanup();
  }
});

test("an off-host link with a Medal clip id is refused before a batch starts", async () => {
  cleanup();
  clip({ id: "same-id" });
  const cdn = stubCdn(() => videoResponse(new Uint8Array([1])));
  try {
    const { statusCode, text } = await callDownload(["https://evil.example/clips/same-id"]);
    assert.equal(statusCode, 400);
    assert.match(text, /isn't a Medal clip link/);
    assert.equal(cdn.asked.length, 0, "an invalid batch must not start fetching");
    assert.equal(queueStore.get().length, 1, "the invalid request leaves the queue alone");
  } finally {
    cdn.restore();
    cleanup();
  }
});

test("duplicate clip keys are refused instead of producing unrecorded duplicate saves", async () => {
  cleanup();
  const link = clip({ title: "duplicate" });
  const cdn = stubCdn(() => videoResponse(new Uint8Array([1])));
  try {
    const { statusCode, text } = await callDownload([link, link]);
    assert.equal(statusCode, 400);
    assert.match(text, /same clip as an earlier entry/);
    assert.equal(cdn.asked.length, 0, "a duplicate batch must not start fetching");
    assert.equal(queueStore.get().length, 1);
    assert.equal(queueStore.getDone().length, 0);
  } finally {
    cdn.restore();
    cleanup();
  }
});

test("a batch cannot amplify beyond the card cap with repeated short links", async () => {
  cleanup();
  const link = clip({ title: "capped" });
  const cdn = stubCdn(() => videoResponse(new Uint8Array([1])));
  try {
    const { statusCode, text } = await callDownload(Array.from({ length: MAX_CARDS + 1 }, () => link));
    assert.equal(statusCode, 413);
    assert.match(text, /No more than/);
    assert.equal(cdn.asked.length, 0, "an over-cap batch must not start fetching");
    assert.equal(queueStore.get().length, 1);
  } finally {
    cdn.restore();
    cleanup();
  }
});

test("a link the queue no longer holds refuses the batch rather than saving fewer clips", async () => {
  // The page's grid is a view of the queue, and another tab can empty it at any moment. Saving the
  // four clips that are still there for a press that ticked six would report "Saved 4 clips" for a
  // request the user made in good faith — and the batch's own total is what its progress bar counts
  // against, so a silently shortened batch is a bar that lies.
  cleanup();
  const cdn = stubCdn(() => videoResponse(new Uint8Array([1])));
  try {
    const kept = clip({ title: "kept" });
    const gone = "https://medal.tv/clips/neverqueued";
    const { statusCode, text } = await callDownload([kept, gone]);
    assert.equal(statusCode, 400);
    assert.match(text, /no longer in the queue/);
    assert.ok(text.includes(gone), "the refusal names the link it couldn't find");
    assert.equal(cdn.asked.length, 0, "a refused batch must not start fetching the clips it did find");
  } finally {
    cdn.restore();
    cleanup();
  }
});

test("a card whose fields are absent still runs, because absent isn't malformed", async () => {
  // A clip Medal disguises has no video url at all until the batch looks one up, and a clip with no
  // title and no date is a real clip. Refusing either would cost the user a save over a field that's
  // simply empty — which is the mistake the check above had to avoid making.
  cleanup();
  const cdn = stubCdn(() => videoResponse(new Uint8Array([1])));
  try {
    const { snapshot } = await runBatch([clip({ title: "", game: "", username: "", thumbnail: "", date: null })]);
    assert.equal(snapshot.done, 1, "the batch ran the clip rather than the request being refused");
  } finally {
    cdn.restore();
    cleanup();
  }
});

test("a clip whose stored url is off-host is never fetched, but doesn't refuse the batch", async () => {
  // The batch used to answer 400 for the whole selection, which was both stricter than the fetcher
  // (which refuses one bad url and recovers a good one per clip) and permanent: the queue kept the
  // bad url, so the user couldn't save the other clips without clearing and re-adding everything.
  cleanup();
  const bytes = new Uint8Array([9, 9, 9]);
  const cdn = stubCdn((url) => {
    if (url.includes("socialVideoUrl")) {
      return new Response(null, { status: 307, headers: { location: clipUrl("recovered") } });
    }
    return videoResponse(bytes);
  });
  try {
    const { started, snapshot } = await runBatch([
      clip({ title: "bad-url", url: "https://evil.example/x.mp4", link: "https://medal.tv/clips/bad1" }),
      clip({ title: "known", url: clipUrl("known") }),
    ]);
    assert.equal(started.total, 2, "one bad url must not cost the user the whole selection");
    assert.deepEqual(batchFiles(), ["bad-url.mp4", "known.mp4"]);
    assert.equal(snapshot.done, 2);
    assert.ok(
      !cdn.asked.some((url) => url.includes("evil.example")),
      `the off-host url was fetched anyway: ${cdn.asked.join(" ")}`,
    );
  } finally {
    cdn.restore();
    cleanup();
  }
});

test("a clip whose stored url is off-host and can't be re-resolved fails that clip alone", async () => {
  // The other half: dropping the url is only safe because a clip that can't be re-resolved fails on
  // its own and the batch carries on. Otherwise a bad card would be a silent skip.
  cleanup();
  const cdn = stubCdn(() => videoResponse(new Uint8Array([1])));
  try {
    const { started, snapshot } = await runBatch([
      // The recovery stub gives no usable URL, so this valid clip fails on its own.
      clip({ title: "unrecoverable", url: "https://evil.example/x.mp4", link: "https://medal.tv/clips/unrecoverable" }),
      clip({ title: "known", url: clipUrl("known") }),
    ]);
    assert.equal(started.total, 2);
    assert.equal(snapshot.done, 1, "the good clip is still saved");
    assert.equal(snapshot.failed, 1, "the bad one is counted as failed, not skipped silently");
    assert.deepEqual(batchFiles(), ["known.mp4"]);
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
    const { started, snapshot } = await runBatch([clip({ title: "my clip" })]);
    assert.match(started.job, /^[0-9a-f]{24}$/, "the POST names the batch it started");
    assert.deepEqual(
      { total: snapshot.total, done: snapshot.done, failed: snapshot.failed, running: snapshot.running },
      { total: 1, done: 1, failed: 0, running: false },
    );

    // The title's space became a hyphen on the way in — `clean` in shared/filename.js, the same code
    // the panel's preview runs, so the name on disk is the name the user was shown.
    const written = fs.readFileSync(batchFile("my-clip.mp4"));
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
    const { snapshot } = await runBatch([clip({ title: "streamed" })]);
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
    await runBatch([clip({ title: "dated", date })]);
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
    await runBatch([clip({ title: "same" }), clip({ title: "same" }), clip({ title: "same" })]);
    const names = batchFiles();
    assert.deepEqual(names, ["same.mp4", "same_1.mp4", "same_2.mp4"]);
  } finally {
    cdn.restore();
    cleanup();
  }
});

test("a batch names its files from the stored settings, with no page attached", async () => {
  // The reason the settings moved to the server at all. A save runs on the server's clock and can
  // finish with every tab closed, so the names have to be decided by something that's still there —
  // which means this test asks for the batch and then never asks again: no `GET`, no snapshot, no
  // page. The files on disk are the only evidence.
  cleanup();
  const cdn = stubCdn(() => videoResponse(new Uint8Array([1])));
  // A template the page could never have produced by accident: title and game, reversed order, dotted
  // date. If the batch were naming files off anything but the stored settings, these names wouldn't
  // match.
  const stored = filenameSettings.set({
    order: ["time", "date", "title", "username", "game"],
    enabled: ["game", "date", "title"],
    dateFormat: "dotted",
  });
  assert.ok(stored.ok, "the template has to be one the store accepts");
  // And it really is on disk, in the data folder — which is what makes it survive a restart, and what
  // the Docker mount is for.
  assert.ok(
    fs.existsSync(path.join(SETTINGS_DIR, "settings.json")),
    "the settings must be persisted under DATA_DIR, not only held in memory",
  );
  try {
    const started = await callDownload(
      [clip({ title: "First", game: "minecraft", date: "2024-07-04T20:00:00.000Z" })],
      "America/Los_Angeles",
    );
    assert.equal(started.statusCode, 202);

    const names = await waitForFiles(2000);
    // The pieces come out in the *order* the settings give, filtered to the enabled parts — so date,
    // title, game here. The date and time are Los Angeles wall-clock (July, so UTC-7), not UTC's
    // 20:00 and not the server's zone.
    assert.deepEqual(names, ["04.07.2024_First_Minecraft.mp4"]);
  } finally {
    cdn.restore();
    cleanup();
    filenameSettings.set(TITLE_ONLY);
  }
});

/**
 * Waits for the batch to have written its files, without asking the server about it.
 *
 * Deliberately not a poll: the point of the test above is that nothing is attached, so the only way
 * to learn the batch finished is to look at the folder it writes into.
 */
async function waitForFiles(timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const dirs = fs.readdirSync(OUT_DIR, { withFileTypes: true }).filter((entry) => entry.isDirectory());
    if (dirs.length === 1) {
      const files = fs.readdirSync(path.join(OUT_DIR, dirs[0].name));
      if (files.length) return files.sort();
    }
    if (Date.now() >= deadline) return fs.readdirSync(OUT_DIR).length ? batchFiles() : [];
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test("a batch is saved into one dated subfolder named for the fetch time", async () => {
  cleanup();
  const cdn = stubCdn(() => videoResponse(new Uint8Array([1])));
  try {
    const before = new Date();
    await runBatch([clip({ title: "a" }), clip({ title: "b" })]);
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

test("a batch spanning two profiles files each uploader's clips in their own subfolder", async () => {
  cleanup();
  const cdn = stubCdn(() => videoResponse(new Uint8Array([1])));
  try {
    await runBatch([
      clip({ title: "a", username: "alice" }),
      clip({ title: "b", username: "bob" }),
      clip({ title: "c", username: "alice" }),
    ]);
    const dated = fs.readdirSync(OUT_DIR);
    assert.equal(dated.length, 1, "still one dated folder for the batch");
    const batch = path.join(OUT_DIR, dated[0]);
    // The two uploaders each get a folder, and each clip lands in its uploader's.
    assert.deepEqual(fs.readdirSync(batch).sort(), ["alice", "bob"]);
    assert.deepEqual(fs.readdirSync(path.join(batch, "alice")).sort(), ["a.mp4", "c.mp4"]);
    assert.deepEqual(fs.readdirSync(path.join(batch, "bob")), ["b.mp4"]);
  } finally {
    cdn.restore();
    cleanup();
  }
});

test("the folder stamp uses the client's zone, not the server's", async () => {
  cleanup();
  const cdn = stubCdn(() => videoResponse(new Uint8Array([1])));
  try {
    // Kiritimati is UTC+14 year-round, so it's the widest fixed offset a real populated zone has:
    // its wall clock is 14 hours ahead of the UTC instant whatever the server's own zone happens to
    // be. A minute offset could have said the same thing — but only for the half the year in which
    // it was true, which is the whole reason the header carries a name.
    const zone = "Pacific/Kiritimati";
    const before = new Date();
    await runBatch([clip({ title: "a" })], zone);
    const after = new Date();

    const folder = fs.readdirSync(OUT_DIR)[0];
    assert.match(folder, /^\d{4}-\d{2}-\d{2}_\d{2}\.\d{2}\.\d{2}$/);
    // Built through the same helper the server uses, so this asserts on the *zone* rather than on an
    // arithmetic offset — and reading the stamp back as a local instant would make the test depend on
    // the server's own TZ, which is exactly the coupling that let a double-shift slip through before.
    assert.ok(stampIn(before, zone) <= folder && folder <= stampIn(new Date(after.getTime() + 1000), zone), `stamp ${folder} is not ${zone}'s wall clock`);
  } finally {
    cdn.restore();
    cleanup();
  }
});

test("a zone the server doesn't recognise names the batch in UTC rather than failing it", async () => {
  cleanup();
  const cdn = stubCdn(() => videoResponse(new Uint8Array([1])));
  try {
    const before = new Date();
    await runBatch([clip({ title: "a" })], "Not/AZone");
    const after = new Date();

    const folder = fs.readdirSync(OUT_DIR)[0];
    // UTC, not the server's own zone and not a crash: a page that sent something silly still gets its
    // clips, into a folder whose name is at least honest about the clock it came from.
    assert.ok(stampIn(before, "UTC") <= folder && folder <= stampIn(new Date(after.getTime() + 1000), "UTC"), `stamp ${folder} is not UTC`);
  } finally {
    cdn.restore();
    cleanup();
  }
});

test("a hostile title cannot escape the output folder", async () => {
  cleanup();
  const cdn = stubCdn(() => videoResponse(new Uint8Array([1])));
  try {
    await runBatch([clip({ title: "../../../../etc/pwned" })]);
    // Nothing should have been written outside the batch's dated folder, and the clip lands as a
    // bare basename inside it. The traversal is now stripped by `clean` in shared/filename.js rather
    // than by the writer, because the writer builds the name itself — which is the stronger position:
    // there is no longer a client-supplied filename for it to be taken in by.
    assert.deepEqual(batchFiles(), ["etcpwned.mp4"]);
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
      clip({ title: "good1", url: clipUrl("good1") }),
      clip({ title: "bad", url: clipUrl("bad") }),
      clip({ title: "good2", url: clipUrl("good2") }),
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
      clip({ title: "recovered", url: clipUrl("stale"), link: "https://medal.tv/clips/stale" }),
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
      clip({ title: "unresolved", url: "", link: "https://medal.tv/clips/aaa" }),
      clip({ title: "known", url: clipUrl("known") }),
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

      await runBatch([clip({ title: "a" })]);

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

/** The batch folder's stamp for `date`, as it would read in `zone`. Fixed width, so strings compare. */
function stampIn(date, zone) {
  const p = zonedParts(date, zone);
  return `${p.year}-${p.month}-${p.day}_${p.hour}.${p.minute}.${p.second}`;
}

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
    const body = `data=${encodeURIComponent(JSON.stringify([clip({ title: "form" })]))}`;
    const result = await callDownload(body, undefined, "application/x-www-form-urlencoded");
    assert.equal(result.statusCode, 400);
    assert.match(result.text, /not valid JSON/, "it's refused as the malformed body it is, not as an empty selection");
    assert.equal(cdn.asked.length, 0, "a refused body must not reach the CDN");
  } finally {
    cdn.restore();
    cleanup();
  }
});
