import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";

// The "Retry N failed" list lives on the server.
//
// It used to be a page-side array built from the snapshots that page happened to be watching, which
// meant the offer — and the only record of which clips were owed another go — vanished on a reload,
// and never existed at all for a batch that finished with every tab closed. It's derived from the last
// batch to finish (see `retryOffer` in src/jobs/download-jobs.js) and answered by GET /retry, so a
// page that arrives late, or late by an hour, is told the same thing.
//
// What these cases pin down is the *lifetime* of the offer, because that's the part with a user
// attached to it: it must outlive the job it came from, it must survive a batch the server refused
// (which saved nothing and so invalidated nothing), and it must go when a new batch is accepted or
// when the grid it referred to is emptied.
//
// The real store singletons are used, because the interesting fact is that the offer and the grid are
// talking about the same clips.

const OUT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "badge-retry-out-"));
process.env.OUTPUT_DIR = OUT_DIR;
const STATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "badge-retry-state-"));
process.env.DATA_DIR = STATE_DIR;

const { handleDownload, handleDownloadStatus } = await import("../../src/routes/download.js");
const { handleRetryStatus } = await import("../../src/routes/retry.js");
const { createCollectionHandler } = await import("../../src/routes/collection.js");
const { collectionStore } = await import("../../src/collection/store.js");
const { resetDownloadJobs } = await import("../../src/jobs/download-jobs.js");
const { clearUrlCache } = await import("../../src/medal/url-cache.js");

const CDN = "https://cdn.medal.tv/mediac";
const clipUrl = (id) => `${CDN}/${id}.mp4?auth=exp=9999999999~hmac=abc`;
const link = (id) => `https://medal.tv/clips/${id}`;

/** One server answering the three endpoints the Retry offer is made of. */
async function startServer() {
  const handleCollection = createCollectionHandler();
  const server = http.createServer((request, response) => {
    const url = new URL(request.url, "http://localhost");
    let work;
    if (url.pathname === "/retry") work = handleRetryStatus(request, response);
    else if (url.pathname === "/collection") work = handleCollection(request, response);
    else if (request.method === "POST") work = handleDownload(request, response);
    else work = handleDownloadStatus(request, response, url);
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
    port,
    post: (payload) => send("POST", "/download", JSON.stringify(payload)),
    get: (job) => send("GET", `/download${job ? `?job=${job}` : ""}`),
    retry: () => send("GET", "/retry"),
    clear: () => send("DELETE", "/collection"),
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

const clip = (over = {}) => ({ url: clipUrl("aaa"), name: "clip", date: "2024-05-01T12:00:00.000Z", size: 0, link: "", ...over });
const body = (text) => JSON.parse(text);

/**
 * A CDN that writes the clips named in `ok` and fails every other one.
 *
 * A 404 is used for the failures rather than a thrown fetch: it's what a dead signed url looks like,
 * and it's answered without the retry-against-a-fresh-url path spending a second on Medal's API first.
 */
function selectiveCdn(ok) {
  const allowed = new Set(ok);
  const original = globalThis.fetch;
  globalThis.fetch = async (href) =>
    allowed.has(String(href)) ? new Response(new Uint8Array([1, 2, 3]), { status: 200 }) : new Response("", { status: 404 });
  return { restore: () => (globalThis.fetch = original) };
}

async function pollUntil(server, jobId, predicate, label = "a finished batch", tries = 400) {
  for (let i = 0; i < tries; i += 1) {
    const answer = await server.get(jobId);
    assert.equal(answer.statusCode, 200, `poll for ${label} failed: ${answer.text}`);
    const snapshot = body(answer.text);
    if (predicate(snapshot)) return snapshot;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`never saw ${label} for job ${jobId}`);
}

/** Runs a batch to the end and hands back its id. */
async function runBatch(server, clips) {
  const started = await server.post(clips);
  assert.equal(started.statusCode, 202, `batch was refused: ${started.text}`);
  const job = body(started.text).job;
  await pollUntil(server, job, (snapshot) => !snapshot.running);
  return job;
}

/** Each case starts from an empty grid, no jobs, no offer and no url cache. */
function fresh() {
  resetDownloadJobs();
  collectionStore.reset();
  clearUrlCache();
  for (const entry of fs.readdirSync(OUT_DIR)) fs.rmSync(path.join(OUT_DIR, entry), { recursive: true, force: true });
}

test("a batch that failed clips offers them back, and the offer is the server's answer", async () => {
  fresh();
  const server = await startServer();
  const cdn = selectiveCdn([clipUrl("aaa")]);
  try {
    await runBatch(server, [clip({ link: link("aaa"), url: clipUrl("aaa") }), clip({ link: link("bbb"), url: clipUrl("bbb") })]);

    const offer = body((await server.retry()).text);
    assert.match(offer.job, /^[0-9a-f]{24}$/, "the offer has to say which batch these clips failed in");
    assert.deepEqual({ count: offer.clips.length, permanent: offer.permanent }, { count: 1, permanent: 0 });
    assert.equal(offer.clips[0].link, link("bbb"), "the clip that failed is the one offered");
  } finally {
    cdn.restore();
    await server.close();
  }
});

test("a page that never saw the batch is told the same thing as one that did", async () => {
  // The whole reason the list moved: a batch runs on the server's clock, so the tab that started it
  // may be closed, reloaded, or simply never have existed by the time anyone wants to know what it
  // failed to write.
  //
  // A second server over the same module state is the closest thing to that reload here — a new
  // connection, no job id, and not one poll of `/download` in its history. It gets the same answer,
  // because the answer never depended on having watched anything.
  fresh();
  const first = await startServer();
  const cdn = selectiveCdn([clipUrl("aaa")]);
  try {
    await runBatch(first, [clip({ link: link("aaa"), url: clipUrl("aaa") }), clip({ link: link("bbb"), url: clipUrl("bbb") })]);
  } finally {
    cdn.restore();
    await first.close();
  }

  const reopened = await startServer();
  try {
    const offer = body((await reopened.retry()).text);
    assert.deepEqual(offer.clips.map((card) => card.link), [link("bbb")]);
    assert.match(offer.job, /^[0-9a-f]{24}$/, "and it still says which batch they failed in");
  } finally {
    await reopened.close();
  }
});

test("a batch that saved everything leaves no offer", async () => {
  fresh();
  const server = await startServer();
  const cdn = selectiveCdn([clipUrl("aaa")]);
  try {
    await runBatch(server, [clip({ link: link("aaa"), url: clipUrl("aaa") })]);
    const offer = body((await server.retry()).text);
    assert.deepEqual(offer, { clips: [], permanent: 0, job: "" });
  } finally {
    cdn.restore();
    await server.close();
  }
});

test("a new batch clears the offer, but only once the server has taken it", async () => {
  fresh();
  const server = await startServer();
  const cdn = selectiveCdn([clipUrl("aaa")]);
  try {
    await runBatch(server, [clip({ link: link("aaa"), url: clipUrl("aaa") }), clip({ link: link("bbb"), url: clipUrl("bbb") })]);
    assert.equal(body((await server.retry()).text).clips.length, 1);

    // A second request while the first batch's job is still addressable and running would be refused
    // — but the first batch is over, so this one is accepted, and *that* is the moment the old offer
    // goes. It's cleared inside `startJob`, after the busy/stopping refusals have returned early.
    const second = await server.post([clip({ link: link("ccc"), url: clipUrl("ccc") })]);
    assert.equal(second.statusCode, 202, `the second batch should have been accepted: ${second.text}`);
    assert.deepEqual(body((await server.retry()).text).clips, [], "an accepted batch supersedes the last one's failures");

    await pollUntil(server, body(second.text).job, (snapshot) => !snapshot.running);
  } finally {
    cdn.restore();
    await server.close();
  }
});

test("clearing the collection drops the offer", async () => {
  fresh();
  const server = await startServer();
  const cdn = selectiveCdn([clipUrl("aaa")]);
  try {
    await runBatch(server, [clip({ link: link("aaa"), url: clipUrl("aaa") }), clip({ link: link("bbb"), url: clipUrl("bbb") })]);
    assert.equal(body((await server.retry()).text).clips.length, 1);

    assert.equal((await server.clear()).statusCode, 200);
    assert.deepEqual(body((await server.retry()).text).clips, [], "the clips the button offered are gone with the grid");
  } finally {
    cdn.restore();
    await server.close();
  }
});

test("a clip Medal refused is counted as permanent rather than offered", async () => {
  fresh();
  const server = await startServer();
  const cdn = selectiveCdn([]);
  try {
    // Both clips fail, but one of them is failed *for good*: its card carries Medal's refusal and no
    // url, so asking again is a guaranteed second failure. The other is a CDN hiccup and is offered.
    collectionStore.addClips([{ link: link("aaa"), title: "Refused" }]);
    await runBatch(server, [
      clip({ link: link("aaa"), url: "" }),
      clip({ link: link("bbb"), url: clipUrl("bbb") }),
    ]);
    // Medal said no to the first one (what the link walk records when a clip page answers and names
    // nothing). The batch itself can't record that — it only knows the download failed.
    collectionStore.stampLinkFailed(link("aaa"), "2026-01-01T00:00:00.000Z");

    const offer = body((await server.retry()).text);
    assert.deepEqual(offer.clips.map((card) => card.link), [link("bbb")]);
    assert.equal(offer.permanent, 1, "the refused clip is named in the status line, not offered");
  } finally {
    cdn.restore();
    await server.close();
  }
});

test("a refused clip that later wins a url becomes retryable again", async () => {
  fresh();
  const server = await startServer();
  const cdn = selectiveCdn([]);
  try {
    collectionStore.addClips([{ link: link("aaa"), title: "Refused" }]);
    await runBatch(server, [clip({ link: link("aaa"), url: "" })]);
    collectionStore.stampLinkFailed(link("aaa"), "2026-01-01T00:00:00.000Z");
    assert.equal(body((await server.retry()).text).permanent, 1);

    // The link walk wins a url. `stampUrl` clears the refusal, and the offer is derived against the
    // grid on every call, so this clip is worth asking about again — which is why the split isn't
    // recorded at the moment the batch ends.
    collectionStore.stampUrl(link("aaa"), clipUrl("aaa"));
    const offer = body((await server.retry()).text);
    assert.deepEqual(offer.clips.map((card) => card.link), [link("aaa")]);
    assert.equal(offer.clips[0].url, clipUrl("aaa"), "the offer carries the url the walk just won");
    assert.equal(offer.permanent, 0);
  } finally {
    cdn.restore();
    await server.close();
  }
});

test("a failed clip that has left the grid is still offered", async () => {
  fresh();
  const server = await startServer();
  const cdn = selectiveCdn([clipUrl("aaa")]);
  try {
    await runBatch(server, [clip({ link: link("aaa"), url: clipUrl("aaa") }), clip({ link: link("bbb"), url: clipUrl("bbb") })]);
    collectionStore.removeClips([link("bbb")]);

    // It's the clip the user pressed Download on, and the batch's own record carries the url and
    // metadata a retry needs. Dropping it because a tile went away would lose the one thing they can
    // act on — so it comes back rebuilt from the card the batch was working from.
    const offer = body((await server.retry()).text);
    assert.deepEqual(offer.clips.map((card) => card.link), [link("bbb")]);
    assert.equal(offer.clips[0].url, clipUrl("bbb"));
  } finally {
    cdn.restore();
    await server.close();
  }
});

test("a clip still on the grid is offered as its stored card, not the batch's copy", async () => {
  fresh();
  const server = await startServer();
  const cdn = selectiveCdn([clipUrl("aaa")]);
  try {
    collectionStore.addClips([{ link: link("bbb"), title: "On the grid", url: clipUrl("newer") }]);
    await runBatch(server, [
      clip({ link: link("aaa"), url: clipUrl("aaa") }),
      clip({ link: link("bbb"), url: clipUrl("older"), title: "From the batch" }),
    ]);

    const offer = body((await server.retry()).text);
    assert.equal(offer.clips.length, 1);
    assert.equal(offer.clips[0].url, clipUrl("newer"), "the grid's fresher url wins over the batch's stale one");
    assert.equal(offer.clips[0].title, "On the grid", "and it's the tile the user is looking at");
  } finally {
    cdn.restore();
    await server.close();
  }
});

test("a cancelled batch offers nothing, because its un-saved clips may never have run", async () => {
  fresh();
  process.env.SAVE_CONCURRENCY = "1";
  const server = await startServer();
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  const original = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response(
      new ReadableStream({
        async pull(controller) {
          await gate;
          controller.enqueue(new Uint8Array([1]));
          controller.close();
        },
      }),
      { status: 200 },
    );
  try {
    const started = await server.post([clip({ link: link("aaa"), url: clipUrl("aaa") }), clip({ link: link("bbb"), url: clipUrl("bbb") })]);
    const job = body(started.text).job;
    // Cancel while the first clip is still held open: the second was never reached, so calling it a
    // failure and re-offering it would be a lie.
    await pollUntil(server, job, (snapshot) => snapshot.active.length > 0, "a clip in flight");
    const cancelled = await new Promise((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port: server.port, method: "DELETE", path: `/download?job=${job}` }, resolve);
      req.on("error", reject);
      req.end();
    });
    await cancelled;
    release();
    await pollUntil(server, job, (snapshot) => !snapshot.running);

    assert.deepEqual(body((await server.retry()).text).clips, [], "a batch that stopped early has no failures to offer");
  } finally {
    release();
    globalThis.fetch = original;
    delete process.env.SAVE_CONCURRENCY;
    await server.close();
  }
});

test("a batch that never ran offers nothing, because its one reason is fixable", async () => {
  fresh();
  const server = await startServer();
  const cdn = selectiveCdn([]);
  try {
    // The output folder can't be made, so every clip "failed" for the same reason the user can go and
    // fix. Re-running the batch changes nothing until they do, so there's no retry to offer.
    fs.chmodSync(OUT_DIR, 0o500);
    const job = await runBatch(server, [clip({ link: link("aaa"), url: clipUrl("aaa") })]);
    const snapshot = body((await server.get(job)).text);
    assert.match(snapshot.error ?? "", /Could not create the output folder/);
    assert.deepEqual(body((await server.retry()).text).clips, []);
  } finally {
    fs.chmodSync(OUT_DIR, 0o700);
    cdn.restore();
    await server.close();
  }
});

test("a batch the server refuses to start leaves the offer standing", async () => {
  // The page's half of this rule — a "busy" answer must leave the button in place — is pinned in
  // test/browser/retry-save.test.js. This is the server's half: `startJob` clears the offer only
  // once it has decided to take the batch, so every refusal returns before that line.
  //
  // It's exercised through the shutdown refusal rather than the busy one, because the busy one can't
  // be reached with an offer standing: only one batch runs at a time, so a batch that's still running
  // (the only thing that makes a POST busy) was itself accepted, and being accepted is exactly what
  // cleared the offer. A server that's stopping is the refusal that can arrive with an offer to lose.
  //
  // Last in the file: `shuttingDown` is a one-way module flag, so this case poisons the module for
  // every case after it.
  fresh();
  const server = await startServer();
  const cdn = selectiveCdn([]);
  try {
    await runBatch(server, [clip({ link: link("bbb"), url: clipUrl("bbb") })]);
    assert.equal(body((await server.retry()).text).clips.length, 1, "the failed clip is offered");

    const { shutdownJobs, startJob } = await import("../../src/jobs/download-jobs.js");
    await shutdownJobs();
    const refused = startJob([clip({ link: link("ccc"), url: clipUrl("ccc") })], 0);
    assert.equal(refused.ok, false, "a batch asked for during shutdown is refused");
    assert.equal(refused.reason, "stopping");

    assert.deepEqual(body((await server.retry()).text).clips.map((card) => card.link), [link("bbb")]);
  } finally {
    cdn.restore();
    await server.close();
  }
});
