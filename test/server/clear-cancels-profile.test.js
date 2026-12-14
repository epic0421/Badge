import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

// "Clear queue" has to stop a profile read, and it has to be the *server* that does it.
//
// A scrape is the one job whose clips reach the page through the *snapshot* rather than only through
// the grid: the page is what puts them there (see `addClips` in public/js/app/fetch-flow.js). So
// cancelling the walk isn't enough — a snapshot that still hands out the list lets any tab that's
// still polling re-add clips the user just deleted, and the tab that pressed the button is often not
// the tab that started the read.
//
// Hence `discard`: a clear empties the clips in both places a snapshot reads from, and marks the job
// so a queue write that was already on the wire when the clear landed is refused rather than applied.
//
// A page's own Cancel is the other half of the picture and must keep working as before: "stop
// reading" says nothing about the grid, so the clips already read stay where the page can draw them.

const STATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "badge-clear-profile-"));
process.env.DATA_DIR = STATE_DIR;

const { handleQueue } = await import("../../src/routes/queue.js");
const { handleProfile, handleProfileStatus, handleProfileCancel } = await import("../../src/routes/profile.js");
const { resetProfileJobs, findJob, activeProfileJobCount } = await import("../../src/jobs/profile-jobs.js");
const { queueStore } = await import("../../src/queue/store.js");

const PROFILE = "https://medal.tv/u/example";
const PAGE_SIZE = 60; // must match src/medal/profile.js

const clipRecord = (i) => ({
  contentId: `clip-${i}`,
  poster: { displayName: "exampleuser" },
  contentTitle: `Clip ${i}`,
  category: { categoryId: 7, categoryName: "Rocket League" },
  created: Date.UTC(2024, 4, 1) - i * 60_000,
  contentUrl: `https://cdn.medal.tv/mediac/clip-${i}.mp4`,
  thumbnailUrl: `https://cdn.medal.tv/thumbs/clip-${i}.jpg`,
  contentShareUrl: `https://medal.tv/clips/clip-${i}`,
  requireLogin: false,
});

const jsonResponse = (value) =>
  new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });

/**
 * Stubs Medal's profile page, guest sign-up and clip feed, and counts every request it starts.
 *
 * `holdFromOffset` parks every clip page at or beyond that offset until `release()`, which is what
 * keeps a scrape genuinely mid-flight so a clear can be issued at an exact count rather than raced.
 * Counting *started* requests is what lets a case say "the clear stopped the walk" — a page that was
 * already in flight when the clear landed is not the walk buying another one.
 */
function fakeMedal({ holdFromOffset = Infinity, pages = 3 } = {}) {
  let releaseGate;
  const gate = new Promise((resolve) => (releaseGate = resolve));
  let released = false;
  let started = 0;
  const total = pages * PAGE_SIZE;

  const handler = async (href) => {
    started += 1;
    const target = new URL(href);

    if (target.pathname.startsWith("/u/")) {
      return new Response('<html>{"profileId":"100000"}</html>', { status: 200 });
    }
    if (target.pathname === "/api/users") {
      return jsonResponse({ auth: { userId: "999", key: "guest-key" } });
    }
    if (target.pathname === "/api/content") {
      const offset = Number(target.searchParams.get("offset"));
      if (offset >= holdFromOffset && !released) await gate;
      const page = [];
      for (let i = offset; i < Math.min(offset + PAGE_SIZE, total); i++) page.push(clipRecord(i));
      return jsonResponse(page);
    }
    return new Response("nope", { status: 404 });
  };

  return {
    handler,
    started: () => started,
    release: () => {
      released = true;
      releaseGate();
    },
  };
}

/**
 * One server per test, holding both routes the page talks to while a scrape is running: `/profile`
 * for the read, `/queue` for the clear. They have to be on one server because the interesting fact is
 * what the clear did to a read that another route is answering.
 */
async function startServer() {
  const server = http.createServer((request, response) => {
    const url = new URL(request.url, "http://localhost");
    const work =
      url.pathname === "/queue"
        ? handleQueue(request, response)
        : Promise.resolve(
            request.method === "POST"
              ? handleProfile(request, response)
              : request.method === "DELETE" && url.pathname === "/profile"
                ? handleProfileCancel(request, response, url)
                : handleProfileStatus(request, response, url),
          );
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
        req.end(typeof body === "string" ? body : JSON.stringify(body));
      } else req.end();
    });

  return {
    postProfile: () => send("POST", "/profile", { url: PROFILE }),
    poll: (job, seen) => send("GET", `/profile?job=${job}${seen ? `&seen=${seen}` : ""}`),
    cancelProfile: (job) => send("DELETE", `/profile?job=${job}`),
    clearQueue: () => send("DELETE", "/queue"),
    add: (payload) => send("POST", "/queue", payload),
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

async function pollUntil(server, jobId, predicate, label) {
  for (let attempt = 0; attempt < 600; attempt++) {
    const answer = await server.poll(jobId);
    assert.equal(answer.status, 200, `poll for ${label} failed: ${JSON.stringify(answer.json)}`);
    if (predicate(answer.json)) return answer.json;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`scrape ${jobId} never gave ${label}`);
}

/** Lets everything the released pages still owe run, including the job's own tail. */
async function settle(rounds = 20) {
  for (let i = 0; i < rounds; i++) await new Promise((resolve) => setTimeout(resolve, 1));
}

function freshState() {
  resetProfileJobs();
  queueStore.reset();
}

/** Runs `run` with a stubbed Medal in place, leaving no job and no queue behind. */
async function withMedal(medal, run) {
  const server = await startServer();
  const original = globalThis.fetch;
  globalThis.fetch = medal.handler;
  try {
    return await run(server);
  } finally {
    globalThis.fetch = original;
    medal.release();
    await server.close();
    freshState();
  }
}

/** The card shape the page sends when it puts a scrape's clips on the server's grid. */
const card = (i) => ({
  link: `https://medal.tv/clips/clip-${i}`,
  url: `https://cdn.medal.tv/mediac/clip-${i}.mp4`,
  title: `Clip ${i}`,
  username: "exampleuser",
  duration: 30,
  createdAt: Date.UTC(2024, 4, 1) - i * 60_000,
});

test("a clear during a read stops the walk and empties what it had read", async () => {
  // Parked on its second page, so the scrape has read exactly one page and is genuinely mid-flight
  // when the clear arrives.
  const medal = fakeMedal({ holdFromOffset: PAGE_SIZE });
  await withMedal(medal, async (server) => {
    const started = await server.postProfile();
    assert.equal(started.status, 202);
    const job = started.json.job;

    const mid = await pollUntil(server, job, (snap) => snap.count >= PAGE_SIZE, "a page of clips");
    assert.equal(mid.running, true, "the read is still going");
    assert.equal(mid.newClips.length, PAGE_SIZE, "and the page watching it is being sent them");

    const cleared = await server.clearQueue();
    assert.equal(cleared.status, 200);
    assert.deepEqual(cleared.json, { clips: [], done: [] });

    // The snapshot is what a following tab draws, so it has to have stopped offering clips — in both
    // the running field and the finished one.
    const after = await server.poll(job);
    assert.equal(after.status, 200);
    assert.equal(after.json.running, false, "the read is over");
    assert.equal(after.json.state, "cancelled");
    assert.equal(after.json.count, 0, "the clips it had read are gone, not merely hidden");
    assert.deepEqual(after.json.clips, []);
    assert.deepEqual(after.json.newClips, []);

    // And the walk really stopped rather than just being ignored: the parked pages answer, and the
    // scrape spends no further request on a grid that no longer exists.
    const bought = medal.started();
    medal.release();
    await settle();
    assert.equal(medal.started(), bought, "no Medal page is bought after the clear");
    assert.equal(findJob(job).collected.length, 0, "a late page doesn't top the list back up");
    assert.deepEqual(queueStore.get(), [], "and nothing reached the emptied grid");
  });
});

test("a clear just after a read finishes still empties its snapshot", async () => {
  // The scrape that ended a moment before the clear is the case a running-job cancel can't reach: it
  // isn't running, so there's nothing to stop, but its snapshot answers with the whole list to
  // whoever polls next — which is exactly the re-add.
  const medal = fakeMedal({ pages: 1 });
  await withMedal(medal, async (server) => {
    const started = await server.postProfile();
    const job = started.json.job;
    const done = await pollUntil(server, job, (snap) => !snap.running, "a finished read");
    assert.equal(done.clips.length, PAGE_SIZE, "the read completed normally");

    const cleared = await server.clearQueue();
    assert.equal(cleared.status, 200);

    const after = await server.poll(job);
    assert.equal(after.status, 200, "the finished read is still addressable");
    assert.equal(after.json.running, false);
    assert.equal(after.json.count, 0);
    assert.deepEqual(after.json.clips, [], "a finished read's snapshot is emptied too");
    assert.equal(after.json.username, "exampleuser", "but what the page's last sentence is built from stays");
  });
});

test("a queue write from a cleared read is refused without a fuss", async () => {
  // The page adds a scrape's clips on the scrape's behalf, so the write it issued a moment before the
  // clear can land afterwards. It names the scrape it came from, and the queue refuses it.
  const medal = fakeMedal({ holdFromOffset: PAGE_SIZE });
  await withMedal(medal, async (server) => {
    const started = await server.postProfile();
    const job = started.json.job;
    await pollUntil(server, job, (snap) => snap.count >= PAGE_SIZE, "a page of clips");

    const cleared = await server.clearQueue();
    assert.equal(cleared.status, 200);

    const stale = await server.add({ op: "add", at: "start", job, clips: [card(0), card(1)] });
    assert.equal(stale.status, 200, "a refusal answers 200: a 4xx would have the page retry it and then");
    assert.deepEqual(stale.json, { clips: [], done: [] }, "and tell the user the server won't store a queue they just emptied");
    assert.deepEqual(queueStore.get(), [], "the cleared clips stayed off the grid");
  });
});

test("an add that names no read, or one a clear didn't touch, is applied as usual", async () => {
  // The refusal is keyed on the scrape, not on "a clear happened": a clip the user picked by hand a
  // second after clearing is theirs to have.
  const medal = fakeMedal({ holdFromOffset: PAGE_SIZE });
  await withMedal(medal, async (server) => {
    const started = await server.postProfile();
    await pollUntil(server, started.json.job, (snap) => snap.count >= PAGE_SIZE, "a page of clips");
    assert.equal((await server.clearQueue()).status, 200);

    const plain = await server.add({ op: "add", at: "end", clips: [card(0)] });
    assert.equal(plain.status, 200);
    assert.equal(plain.json.clips.length, 1, "an add with no job is an ordinary add");

    const other = await server.add({ op: "add", at: "end", job: "00000000-0000-4000-8000-000000000000", clips: [card(1)] });
    assert.equal(other.json.clips.length, 2, "a job the server knows nothing about is nobody's discarded read");
  });
});

test("a page's Cancel still leaves the clips it read on the snapshot", async () => {
  // The other half of the fix. `discard` belongs to a clear alone: pressing Cancel says "stop
  // reading", not "throw away what you read", and the grid those clips are sitting on still exists.
  const medal = fakeMedal({ holdFromOffset: PAGE_SIZE });
  await withMedal(medal, async (server) => {
    const started = await server.postProfile();
    const job = started.json.job;
    await pollUntil(server, job, (snap) => snap.count >= PAGE_SIZE, "a page of clips");

    const cancelled = await server.cancelProfile(job);
    assert.equal(cancelled.status, 200);
    assert.deepEqual(cancelled.json, { job, cancelled: true, clips: PAGE_SIZE }, "DELETE /profile still reports the count it reached");

    const after = await server.poll(job);
    assert.equal(after.json.state, "cancelled");
    assert.equal(after.json.count, PAGE_SIZE, "a user Cancel does not discard the clips");
    assert.equal(after.json.clips.length, PAGE_SIZE);
  });
});

test("a clear with no read running is unaffected", async () => {
  const medal = fakeMedal();
  await withMedal(medal, async (server) => {
    assert.equal(activeProfileJobCount(), 0);
    const cleared = await server.clearQueue();
    assert.equal(cleared.status, 200);
    assert.deepEqual(cleared.json, { clips: [], done: [] });
  });
});
