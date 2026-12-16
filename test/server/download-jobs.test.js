import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";

// A save belongs to the server, not to the request that started it, so these tests are about the
// conversation around the job: what a page is told when it arrives late, what a cancel reports, and
// that nothing attached to a batch can stop it. The downloading itself is covered by download.test.js.
//
// The conversation is now a question and an answer rather than a stream: `POST /download` answers
// `202` with the batch's snapshot, and `GET /download` answers the same snapshot again on demand.
// That makes these tests easier to write than the stream they replace — there is no buffering, no
// leftover half-line, and no race about whether a viewer attached before an event was written,
// because the answer is complete on its own.
//
// One worker, so a two-clip batch really does queue its second clip behind its first — otherwise
// "what's in flight right now" is a race rather than something a test can assert on.
process.env.SAVE_CONCURRENCY = "1";

const OUT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "badge-jobs-"));
process.env.OUTPUT_DIR = OUT_DIR;
// The filename settings are the one thing the server writes to disk, and a batch reads them when it
// starts — so point them at a throwaway file rather than the developer's real one.
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "badge-jobs-data-"));

const { handleDownload, handleDownloadStatus, handleDownloadCancel } = await import("../../src/routes/download.js");
// The queue the save moves cards out of itself. It's the module singleton (the same one `runTask`
// writes into), and it's purely in memory — nothing here can touch a real data folder.
const { queueStore } = await import("../../src/queue/store.js");

const CDN = "https://cdn.medal.tv/mediac";
const clipUrl = (id) => `${CDN}/${id}.mp4?auth=exp=1~hmac=abc`;

/**
 * One server for a test, so a POST and the GETs that follow it share the module's job store.
 * Every test must drain its batch before finishing (poll it to `running: false`): the store is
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

  return {
    post: (payload) => send("POST", "/download", JSON.stringify(payload)),
    get: (job) => send("GET", `/download${job ? `?job=${job}` : ""}`),
    // A poll that says how many cards it already holds — the `?seen=` a watching page sends so a
    // running batch stops re-sending its whole work list.
    getSeen: (job, seen) => send("GET", `/download?job=${job}&seen=${seen}`),
    del: (job) => send("DELETE", `/download?job=${job}`),
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

/**
 * A CDN stub that answers the size probe straight away but holds the real fetch open until
 * `release()`. That's how a test keeps a batch genuinely mid-flight: the job is waiting on the CDN,
 * so a poll that arrives now is arriving at a job that is really still running.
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

/**
 * A CDN that answers the size probe and then throws on the file, so the clip fails for a real reason.
 *
 * The re-resolve is answered too — with no `location`, which is Medal's way of saying it won't hand
 * one over. Left to itself the job would spend seconds retrying a real Medal request before giving up,
 * and a test that waits on that is testing Medal's retry policy rather than the queue.
 */
const brokenCdn = () => async (url, options) => {
  const href = String(url);
  // Both of the re-resolve paths answer "nothing to give" rather than throwing, so the job fails the
  // clip on the CDN's answer instead of spending five seconds on Medal's retry backoff.
  if (href.includes("socialVideoUrl")) return new Response("", { status: 200 });
  if (href.includes("medal.tv/clips/")) return new Response("<html></html>", { status: 200 });
  if (options?.headers?.range) return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
  throw new Error("CDN responded 403");
};

/**
 * Queues a clip the way a profile fetch would, and hands back its link — which is all a batch is
 * asked for now. The page sends links; the server reads the card back out of its own queue, so a test
 * that wants a file called "one.mp4" queues a card titled "one" and asks for it by link.
 *
 * A call gets its own clip id unless the test names one with `id`, because the queue keys on the id:
 * three cards sharing a link are one card.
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

// The template these tests name files with: the title alone, so each assertion is about one thing.
await import("../../src/settings/filename-settings.js").then(({ filenameSettings }) =>
  filenameSettings.set({ order: ["game", "username", "title", "date", "time"], enabled: ["title"], dateFormat: "iso" }),
);

const body = (text) => JSON.parse(text);

/**
 * Polls until the answer matches, the way a page does.
 *
 * A test that wants to assert on a mid-flight snapshot needs the batch to have *reached* the state
 * it's asserting on; a fixed pause was a race. Asking until the answer says so is both deterministic
 * and exactly what the browser does.
 */
async function pollUntil(server, jobId, predicate, label = "matching snapshot", tries = 400) {
  for (let i = 0; i < tries; i += 1) {
    const answer = await server.get(jobId);
    assert.equal(answer.statusCode, 200, `poll for ${label} failed: ${answer.text}`);
    const snapshot = body(answer.text);
    if (predicate(snapshot)) return snapshot;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`never saw ${label} for job ${jobId}`);
}

/** Starts a batch and returns its id, asserting the shape of the `202` every caller gets. */
async function start(server, payload) {
  const result = await server.post(payload);
  assert.equal(result.statusCode, 202, `batch was refused: ${result.text}`);
  assert.match(result.headers["content-type"], /application\/json/);
  const snapshot = body(result.text);
  assert.match(snapshot.job, /^[0-9a-f]{24}$/);
  assert.equal(snapshot.running, true, "a batch that was only queued is still a running job");
  return { started: snapshot, job: snapshot.job };
}

/** Runs a batch to the end and hands back the last answer, which is the outcome. */
async function finish(server, jobId) {
  return pollUntil(server, jobId, (snapshot) => !snapshot.running, "a finished batch");
}

const cleanup = () => {
  for (const entry of fs.readdirSync(OUT_DIR)) fs.rmSync(path.join(OUT_DIR, entry), { recursive: true, force: true });
  // The queue is the module singleton, and every clip these tests ask for is queued in it — so it has
  // to go back to empty, or one test's saved card would turn up in the next one's done list.
  queueStore.reset();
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
async function withCdn(cdn, run) {
  const server = await startServer();
  cleanup();
  const original = globalThis.fetch;
  globalThis.fetch = cdn;
  try {
    return await run(server);
  } finally {
    globalThis.fetch = original;
    await server.close();
    cleanup();
  }
}

test("a POST answers 202 with a snapshot naming the job, and the batch finishes on the server's clock", async () => {
  await withCdn(videoCdn(), async (server) => {
    const { started, job } = await start(server, [clip({ title: "one" })]);
    assert.equal(started.total, 1);
    assert.equal(started.done, 0, "nothing has been fetched at the moment the caller is answered");

    const final = await finish(server, job);
    assert.deepEqual(
      { job: final.job, total: final.total, done: final.done, failed: final.failed, cancelled: final.cancelled, running: final.running },
      { job, total: 1, done: 1, failed: 0, cancelled: false, running: false },
    );
    assert.ok(fs.existsSync(batchFile("one.mp4")));
  });
});

test("a second batch is refused with 409 while one is running", async () => {
  const gate = gateCdn();
  await withCdn(gate.handler, async (server) => {
    const { job } = await start(server, [clip({ title: "first" })]);
    await pollUntil(server, job, (s) => s.active.length === 1, "the clip to be in flight");

    const refused = await server.post([clip({ title: "second" })]);
    assert.equal(refused.statusCode, 409);
    assert.match(refused.text, /GET \/download/, "the refusal points the caller at the batch that is running");

    gate.release();
    await finish(server, job);
  });
});

test("GET with no job answers the batch that's running", async () => {
  const gate = gateCdn();
  await withCdn(gate.handler, async (server) => {
    const { job } = await start(server, [clip({ title: "running" })]);
    await pollUntil(server, job, (s) => s.active.length === 1, "the clip to be in flight");

    const answer = await server.get();
    assert.equal(answer.statusCode, 200);
    const snapshot = body(answer.text);
    assert.equal(snapshot.job, job, "a page that never saw the save begin still finds it");
    assert.equal(snapshot.total, 1);
    assert.equal(snapshot.running, true);

    gate.release();
    await finish(server, job);
  });
});

test("GET with no job says nothing is running, rather than 404ing", async () => {
  // A page asks this on a timer, so an empty answer is ordinary, not a missing resource — a 404 on
  // every tick is a console error in every open tab.
  await withCdn(videoCdn(), async (server) => {
    const answer = await server.get();
    assert.equal(answer.statusCode, 200);
    assert.deepEqual(body(answer.text), { idle: true, running: false });
  });
});

test("GET ?job= answers a finished job, so a page that comes back late is told how it ended", async () => {
  await withCdn(videoCdn(), async (server) => {
    const { job } = await start(server, [clip({ title: "finished" })]);
    await finish(server, job);

    const late = await server.get(job);
    assert.equal(late.statusCode, 200);
    const snapshot = body(late.text);
    assert.equal(snapshot.running, false, "a finished job must not look like it's still going");
    assert.equal(snapshot.done, 1);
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
    const { job } = await start(server, [clip({ title: "stopped" })]);
    await pollUntil(server, job, (s) => s.active.length === 1, "the clip to be in flight");

    const cancelled = await server.del(job);
    assert.equal(cancelled.statusCode, 200);
    const report = body(cancelled.text);
    assert.equal(report.job, job);
    assert.equal(report.cancelled, true);
    assert.equal(report.total, 1);

    gate.release();
    const final = await finish(server, job);
    assert.equal(final.cancelled, true);
    assert.equal(final.failed, 0, "a clip stopped by a cancel is not a failed clip");
    assert.deepEqual(filesInOutput(), [], "a cancelled clip must not land on disk");
  });
});

test("DELETE of an unknown job is refused, and of a finished one says it's over", async () => {
  await withCdn(videoCdn(), async (server) => {
    assert.equal((await server.del("not-a-job")).statusCode, 400);
    assert.equal((await server.del("000000000000000000000000")).statusCode, 404);

    const { job } = await start(server, [clip({ title: "already" })]);
    await finish(server, job);

    const late = await server.del(job);
    assert.equal(late.statusCode, 200);
    assert.equal(body(late.text).cancelled, false, "nothing to cancel, but the job is known");
  });
});

test("DELETE without a job id is refused rather than stopping whatever is running", async () => {
  const gate = gateCdn();
  await withCdn(gate.handler, async (server) => {
    const { job } = await start(server, [clip({ title: "mine" })]);
    await pollUntil(server, job, (s) => s.active.length === 1, "the clip to be in flight");

    const answer = await server.del("");
    assert.equal(answer.statusCode, 400, "a stale page must not be able to stop a save another tab started");

    gate.release();
    await finish(server, job);
  });
});

test("a page that stops asking does not stop the job", async () => {
  // This is the reload, and it's now the trivial case: nothing is attached to a batch, so there is
  // nothing to detach. The batch carries on and the file lands anyway.
  const gate = gateCdn(new Uint8Array([7, 7, 7]));
  await withCdn(gate.handler, async (server) => {
    const { job } = await start(server, [clip({ title: "survivor" })]);
    await pollUntil(server, job, (s) => s.active.length === 1, "the clip to be in flight");

    gate.release();
    const final = await finish(server, job);
    assert.equal(final.done, 1, "the clip finishes with nobody watching");
    assert.ok(fs.existsSync(batchFile("survivor.mp4")));
  });
});

test("a page arriving mid-batch is told the counts so far", async () => {
  // One worker, so the second clip is genuinely queued behind the first: the snapshot can be
  // asserted exactly rather than raced.
  const gate = gateCdn();
  await withCdn(gate.handler, async (server) => {
    const { job } = await start(server, [
      clip({ title: "first", url: clipUrl("first") }),
      clip({ title: "second", url: clipUrl("second") }),
    ]);
    await pollUntil(server, job, (s) => s.active.length === 1, "the first clip to be in flight");

    const snapshot = body((await server.get(job)).text);
    assert.equal(snapshot.total, 2);
    assert.equal(snapshot.done, 0);
    assert.equal(snapshot.active.length, 1, "the clip being fetched should be listed as active");
    assert.equal(snapshot.active[0].index, 0);

    gate.release();
    const final = await finish(server, job);
    assert.equal(final.done, 2);
  });
});

test("the snapshot carries the batch's own cards, so a late page can draw them", async () => {
  const gate = gateCdn();
  await withCdn(gate.handler, async (server) => {
    const { started, job } = await start(server, [
      clip({ title: "My first clip", game: "minecraft", username: "TestUser", thumbnail: "https://cdn.medal.tv/t/1.png", link: "https://medal.tv/games/minecraft/clips/aaa", date: "2024-05-01T12:00:00.000Z", size: 43637588 }),
      clip({ title: "My second clip", url: clipUrl("bbb") }),
    ]);

    // One card per clip, in the order the batch was asked for, each naming the file it will be
    // saved as. This is the list a second tab rebuilds its grid from, so it has to be complete.
    const snapshot = started;
    assert.equal(snapshot.clips.length, 2);
    assert.deepEqual(
      snapshot.clips.map((card) => ({ index: card.index, file: card.file, title: card.title })),
      [
        // The file name is the server's, built from the stored template — not something the page sent.
        { index: 0, file: "My-first-clip.mp4", title: "My first clip" },
        { index: 1, file: "My-second-clip.mp4", title: "My second clip" },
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
    await finish(server, job);
  });
});

test("a snapshot card never carries more than its own fields", async () => {
  await withCdn(videoCdn(), async (server) => {
    const { started, job } = await start(server, [
      clip({ title: "x".repeat(900), thumbnail: "javascript:alert(1)", date: { evil: true }, size: -5, extra: "not asked for" }),
    ]);
    const [card] = started.clips;

    assert.deepEqual(
      Object.keys(card).sort(),
      ["date", "file", "game", "index", "link", "size", "thumbnail", "title", "url", "username"],
      "a card is a fixed shape, not the stored clip echoed back — and it carries no `name`, because " +
        "the name is now the server's to invent and `file` already says what it settled on",
    );
    assert.equal(card.title.length, 500, "an absurd title is trimmed rather than sent to every poller");
    assert.equal(card.thumbnail, "javascript:alert(1)", "the page refuses a non-http thumbnail itself");
    assert.equal(card.date, null, "a date that isn't a string or number is dropped, not forwarded");
    assert.equal(card.size, 0);
    assert.equal(card.extra, undefined);

    await finish(server, job);
  });
});

test("a title too long for the filesystem still saves", async () => {
  // 200 Japanese characters is 600 bytes, well over the 255-byte limit on a path component. The
  // clip is streamed to a temp file and renamed at the end, so an over-long name loses a clip that
  // had already finished downloading.
  const title = "あ".repeat(200);
  await withCdn(videoCdn(), async (server) => {
    const { job } = await start(server, [clip({ title })]);
    const final = await finish(server, job);
    assert.equal(final.done, 1);

    const saved = fs.readdirSync(batchDir());
    assert.equal(saved.length, 1);
    assert.ok(Buffer.byteLength(saved[0], "utf8") <= 255, `${Buffer.byteLength(saved[0], "utf8")} bytes`);
    assert.match(saved[0], /^あ+\.mp4$/);
  });
});

test("a finished clip's card names the file it was saved as, so a page can mark it downloaded", async () => {
  await withCdn(videoCdn(), async (server) => {
    const { job } = await start(server, [clip({ title: "keep-me", link: "https://medal.tv/clips/aaa" })]);
    const final = await finish(server, job);

    // The card carries the name the writer actually used, not one re-derived from the page's
    // template — a batch de-dups collisions with `_2`, so only the writer knows the real name.
    const card = final.clips.find((c) => c.index === 0);
    assert.equal(card.savedAs, "keep-me.mp4");
    assert.ok(Number.isFinite(Date.parse(card.savedAt)), `savedAt should be an ISO timestamp, saw ${card.savedAt}`);
    // And it matches a file that really exists in the batch folder.
    assert.ok(fs.existsSync(batchFile(card.savedAs)), "savedAs must name a file that was written");
  });
});

test("a clip that never finished has no savedAs, so it isn't marked downloaded", async () => {
  const gate = gateCdn();
  await withCdn(gate.handler, async (server) => {
    const { started, job } = await start(server, [clip({ title: "in-flight" })]);
    // Mid-batch, before the rename lands, the card must not claim the clip is saved — otherwise a
    // reload would mark an unsaved clip downloaded and skip it forever.
    assert.equal(started.clips[0].savedAs, undefined);
    gate.release();
    await finish(server, job);
  });
});

// ---- a watching page stops re-fetching the whole work list on every poll ----

test("a running poll that has seen every card is sent an empty list, but keeps its counts", async () => {
  const gate = gateCdn();
  await withCdn(gate.handler, async (server) => {
    const { started, job } = await start(server, [
      clip({ title: "first", url: clipUrl("first") }),
      clip({ title: "second", url: clipUrl("second") }),
    ]);
    // The answer that started the batch carried both cards, so this is the list a page already holds.
    assert.equal(started.clips.length, 2);
    assert.equal(started.count, 2);

    await pollUntil(server, job, (s) => s.active.length === 1, "the first clip to be in flight");

    // The page passes its whole count back as `seen`, so the running batch sends nothing new — the
    // progress bar only needs the counts, and re-sending two cards every 1.5s is the traffic we're
    // removing. `count` still rides along so the answer stays self-describing.
    const answer = await server.getSeen(job, 2);
    assert.equal(answer.statusCode, 200);
    const trimmed = body(answer.text);
    assert.equal(trimmed.running, true);
    assert.deepEqual(trimmed.clips, [], "a page that has seen everything is sent no cards mid-batch");
    assert.equal(trimmed.count, 2, "the batch's own total still comes back so the page can re-report it");
    assert.equal(trimmed.total, 2);

    gate.release();
    await finish(server, job);
  });
});

test("a poll that sends no seen is handed the whole list, as a page that lost its grid needs", async () => {
  const gate = gateCdn();
  await withCdn(gate.handler, async (server) => {
    const { job } = await start(server, [
      clip({ title: "first", url: clipUrl("first") }),
      clip({ title: "second", url: clipUrl("second") }),
    ]);
    await pollUntil(server, job, (s) => s.active.length === 1, "the first clip to be in flight");

    // A page that reloaded sends no `seen` and must be able to rebuild its grid from scratch, so the
    // running batch still sends every card to it.
    const snapshot = body((await server.get(job)).text);
    assert.equal(snapshot.running, true);
    assert.equal(snapshot.clips.length, 2, "no seen means the full work list, so a reload can restore it");

    gate.release();
    await finish(server, job);
  });
});

test("a finished batch ignores seen and sends every card, so the saved marks survive", async () => {
  await withCdn(videoCdn(), async (server) => {
    const { job } = await start(server, [
      clip({ title: "one", url: clipUrl("one"), link: "https://medal.tv/clips/one" }),
      clip({ title: "two", url: clipUrl("two"), link: "https://medal.tv/clips/two" }),
    ]);
    await finish(server, job);

    // Even a page that claims to have seen everything gets the full list back at the end — this is
    // the answer it reads `savedAs` from, and it can only mark clips downloaded from the complete set.
    const final = body((await server.getSeen(job, 2)).text);
    assert.equal(final.running, false);
    assert.equal(final.clips.length, 2, "a finished batch sends every card regardless of seen");
    assert.deepEqual(final.clips.map((c) => c.savedAs).sort(), ["one.mp4", "two.mp4"]);
  });
});

// ---- the save moves its own cards, so a batch that ends with no page open isn't lost ----

test("a finished save moves the clip from the queue to the done list, with no page to report it", async () => {
  await withCdn(videoCdn(), async (server) => {
    // The queue the user is looking at, spelled the way a profile link spells it. The page asks for
    // the clip with the bare /clips/ form, so this also pins the id-matching across the two.
    queueStore.reset();
    queueStore.addClips([
      { link: "https://medal.tv/games/rl/clips/aaa", url: clipUrl("aaa"), title: "one", selected: true },
      { link: "https://medal.tv/clips/zzz", url: clipUrl("zzz"), title: "not in this batch", selected: true },
    ]);

    const { job } = await start(server, ["https://medal.tv/clips/aaa"]);
    await finish(server, job);

    const saved = queueStore.getDone().find((c) => c.link.endsWith("/clips/aaa"));
    assert.ok(saved, "the server moved the card out of the queue as the file landed");
    assert.equal(saved.savedAs, "one.mp4", "under the name it actually wrote");
    assert.ok(Number.isFinite(Date.parse(saved.savedAt)), "and it stamped when");
    assert.deepEqual(
      queueStore.get().map((c) => c.link),
      ["https://medal.tv/clips/zzz"],
      "the queue is only what's left — the saved clip is gone from it",
    );
    queueStore.reset();
  });
});

test("a clip the user removed from the queue mid-batch is not put back", async () => {
  // The batch reports the clip as saved, because the file really is on disk, but the card the user
  // threw away is not this server's to resurrect.
  await withCdn(videoCdn(), async (server) => {
    queueStore.reset();
    queueStore.addClips([{ link: "https://medal.tv/clips/aaa", url: clipUrl("aaa"), title: "one", selected: true }]);

    const { job } = await start(server, ["https://medal.tv/clips/aaa"]);
    queueStore.removeClips(["https://medal.tv/clips/aaa"]);
    await finish(server, job);

    assert.deepEqual(queueStore.get(), [], "nothing came back into the queue");
    assert.deepEqual(queueStore.getDone(), [], "and nothing was added to the done list");
    queueStore.reset();
  });
});

test("a failed clip stays in the queue", async () => {
  // "Retry" is pressing Download again, so a failure has to leave the clip where the next press can
  // see it. Nothing is moved, nothing is marked.
  await withCdn(brokenCdn(), async (server) => {
    queueStore.reset();
    queueStore.addClips([{ link: "https://medal.tv/clips/aaa", url: clipUrl("aaa"), title: "gone", selected: true }]);

    const { job } = await start(server, ["https://medal.tv/clips/aaa"]);
    const final = await finish(server, job);

    assert.equal(final.failed, 1);
    assert.equal(queueStore.get().length, 1, "still queued");
    assert.equal(queueStore.get()[0].savedAs, "", "and unmarked");
    assert.deepEqual(queueStore.getDone(), []);
    queueStore.reset();
  });
});

test("a cancelled save leaves the queue where it was", async () => {
  const gate = gateCdn();
  await withCdn(gate.handler, async (server) => {
    queueStore.reset();
    queueStore.addClips([{ link: "https://medal.tv/clips/aaa", url: clipUrl("aaa"), title: "stopped", selected: true }]);

    const { job } = await start(server, ["https://medal.tv/clips/aaa"]);
    await pollUntil(server, job, (s) => s.active.length === 1, "the clip to be in flight");
    await server.del(job);
    gate.release();
    await finish(server, job);

    assert.equal(queueStore.get().length, 1, "a clip discarded mid-write is still owed a download");
    assert.equal(queueStore.get()[0].savedAs, "");
    assert.deepEqual(queueStore.getDone(), []);
    queueStore.reset();
  });
});

// ---- the folders a batch leaves behind ----

/** Every folder name directly inside the downloads folder. */
const dirsIn = () => fs.readdirSync(OUT_DIR, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);

/** Every file name anywhere under the downloads folder, so a test can ask "did anything land at all?". */
function filesInOutput(dir = OUT_DIR, found = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) filesInOutput(path.join(dir, entry.name), found);
    else found.push(entry.name);
  }
  return found.sort();
}

/** Mirrors the server's folder stamp: local wall-clock time, dots between the time parts. */
function localStamp(date) {
  const p = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())}_${p(date.getHours())}.${p(date.getMinutes())}.${p(date.getSeconds())}`;
}

/** A CDN that saves every clip except the named ids. */
const partlyBrokenCdn = (failIds) => async (url, options) => {
  const href = String(url);
  if (href.includes("socialVideoUrl")) return new Response("", { status: 200 });
  if (href.includes("medal.tv/clips/")) return new Response("<html></html>", { status: 200 });
  if (options?.headers?.range) return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
  if (failIds.some((id) => href.includes(`/${id}.mp4`))) throw new Error("CDN responded 403");
  return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
};

test("a batch whose every clip failed leaves no folder behind", async () => {
  await withCdn(brokenCdn(), async (server) => {
    const { job } = await start(server, [clip({ id: "one", title: "one" }), clip({ id: "two", title: "two" })]);
    const final = await finish(server, job);

    assert.equal(final.done, 0);
    assert.equal(final.failed, 2);
    assert.deepEqual(dirsIn(), [], "the dated folder the batch made for itself is gone again");
  });
});

test("a batch cancelled before its first write leaves no folder behind", async () => {
  const gate = gateCdn();
  await withCdn(gate.handler, async (server) => {
    const { job } = await start(server, [clip({ id: "held", title: "held" })]);
    await pollUntil(server, job, (s) => s.active.length === 1, "the clip to be in flight");
    await server.del(job);
    gate.release();
    await finish(server, job);

    assert.deepEqual(dirsIn(), [], "a folder nothing was ever written into isn't left in the downloads folder");
  });
});

test("a batch that saved one clip keeps its folder", async () => {
  await withCdn(partlyBrokenCdn(["bad"]), async (server) => {
    const { job } = await start(server, [clip({ id: "good", title: "kept" }), clip({ id: "bad", title: "lost" })]);
    const final = await finish(server, job);

    assert.equal(final.done, 1);
    assert.equal(final.failed, 1);
    assert.equal(dirsIn().length, 1, "the folder holds a file, so it stays");
    assert.deepEqual(fs.readdirSync(batchDir()).sort(), ["kept.mp4"]);
  });
});

test("an uploader folder whose only clip failed is removed, its neighbours kept", async () => {
  // Two uploaders is what makes the batch split into per-uploader folders at all. `alice`'s folder is
  // made just before her clip is attempted, so a failure after that point is the case that used to
  // leave an empty folder beside a batch that had otherwise saved things.
  await withCdn(partlyBrokenCdn(["a1"]), async (server) => {
    const { job } = await start(server, [clip({ id: "a1", title: "alice one", username: "alice" }), clip({ id: "b1", title: "bob one", username: "bob" })]);
    const final = await finish(server, job);

    assert.equal(final.done, 1);
    assert.equal(final.failed, 1);
    assert.equal(dirsIn().length, 1, "the dated folder stays — it has bob in it");
    assert.deepEqual(fs.readdirSync(batchDir()).sort(), ["bob"], "and only bob's folder is left inside it");
    assert.deepEqual(fs.readdirSync(path.join(batchDir(), "bob")).sort(), ["bob-one.mp4"]);
  });
});

test("a removed batch folder frees its name for the next batch", async () => {
  // The `_1`, `_2` stepping is how two batches in the same second avoid sharing a folder — and
  // avoiding each other's files. A batch that claimed a name and then saved nothing has to give it
  // back, or the next batch steps to `_2` and the downloads folder fills with gaps.
  await withCdn(brokenCdn(), async (server) => {
    for (let attempt = 0; attempt < 6; attempt++) {
      cleanup();
      const stamp = localStamp(new Date());
      // An earlier batch's folder, so this one is pushed to `<stamp>_1`.
      fs.mkdirSync(path.join(OUT_DIR, stamp), { recursive: true });

      const first = await start(server, [clip({ id: "gone", title: "gone" })]);
      await finish(server, first.job);
      assert.deepEqual(dirsIn(), [stamp], "the failed batch's `_1` folder is gone, the earlier one untouched");

      globalThis.fetch = videoCdn();
      const second = await start(server, [clip({ id: "kept", title: "kept" })]);
      await finish(server, second.job);

      const landed = dirsIn().filter((name) => fs.existsSync(path.join(OUT_DIR, name, "kept.mp4")));
      assert.equal(landed.length, 1, `the second batch's file should be in exactly one folder, saw ${dirsIn()}`);
      if (landed[0] === `${stamp}_1`) return;

      // The clock ticked over between the two batches, so the second never needed the freed name.
      globalThis.fetch = brokenCdn();
    }
    assert.fail("never got two batches in the same second — clock moved too fast to tell");
  });
});
