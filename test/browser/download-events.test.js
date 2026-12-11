import { test } from "node:test";
import assert from "node:assert/strict";

import { clipFromCard, partitionFailed, progressLabel, startDownload, watchRunningDownload } from "../../public/js/app/download.js";

// A snapshot is the whole state of a batch, so these tests are about what a page does with one
// answer and with the ones that follow it: what it reports when the batch belongs to another tab,
// what it reports when it comes back to one it lost, and what it reports when the server stops
// answering.

/** A JSON Response carrying `value`. */
const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

/**
 * Installs a fake `fetch` for one test and records what it saw.
 *
 * A route's value may be a Response (used verbatim) or an array of them, handed out one per call —
 * which is how a test describes a batch that moves between polls.
 */
function stubFetch(routes) {
  const seen = [];
  const previous = globalThis.fetch;
  const calls = new Map();
  globalThis.fetch = async (url, options = {}) => {
    const method = (options.method || "get").toUpperCase();
    seen.push({ method, url, body: options.body });
    // Matched on the path alone: a poll names the job it's asking about, and which job that is is
    // the poller's business rather than the test's.
    const key = `${method} ${url.split("?")[0]}`;
    const handler = routes[key];
    if (handler === undefined) throw new Error(`unexpected fetch: ${method} ${url}`);
    // An array is a script: each call to *that route* gets the next Response, and the last one
    // repeats. Counted per route so a test can put a `DELETE` in the middle of a poll script.
    if (Array.isArray(handler)) {
      const nth = calls.get(key) ?? 0;
      calls.set(key, nth + 1);
      return handler[Math.min(nth, handler.length - 1)];
    }
    return handler;
  };
  return { seen, restore: () => (globalThis.fetch = previous) };
}

/** A timer that never fires, so a test can assert on the first answer alone. */
const frozenTimer = () => ({ set: () => 0, clear: () => {}, fired: 0 });

/**
 * A timer that runs the next poll on a later macrotask, up to `limit` times.
 *
 * A microtask loop would starve the test runner if a case ever left a watch running, and a bounded
 * timer turns that hang into a failure that says so.
 */
function steppingTimer(limit = 10) {
  let scheduled = 0;
  return {
    set(fn) {
      if (scheduled >= limit) throw new Error("poll loop outlived the test's step budget");
      scheduled += 1;
      const handle = setTimeout(fn, 0);
      return handle;
    },
    clear(handle) {
      clearTimeout(handle);
    },
  };
}

const CLIPS = [{ link: "https://medal.tv/clips/abc", name: "A clip", url: "https://cdn.medal.tv/a.mp4" }];

const running = (over = {}) => ({ job: "j1", total: 4, done: 1, failed: 0, running: true, active: [], clips: [], ...over });

// ---- progressLabel ----

test("the caption names the .mp4 filename rather than the title", () => {
  // A clip that has just started carries both the raw title (`name`) and the saved filename
  // (`file`). The caption must pick `file`: preferring the title makes it change the moment bytes
  // start flowing, because a clip reporting bytes carries only `file` — that flip is the pop-in.
  const start = { index: 0, name: "Minecraft EpicOOF", file: "Minecraft_EpicOOF.mp4", status: "start" };
  assert.equal(progressLabel(0, 4, [start]), "Downloading 0/4 — Minecraft_EpicOOF.mp4");

  const progress = { index: 0, file: "Minecraft_EpicOOF.mp4", status: "progress", bytes: 1024, total: 4096 };
  assert.equal(progressLabel(0, 4, [progress]), "Downloading 0/4 — Minecraft_EpicOOF.mp4");
});

test("a clip with no filename falls back to its title", () => {
  // Defensive: `file` is always present today, but an entry missing it shouldn't render "undefined".
  assert.equal(progressLabel(1, 3, [{ index: 0, name: "just a title" }]), "Downloading 1/3 — just a title");
});

test("the caption drops the filename once nothing is in flight", () => {
  assert.equal(progressLabel(4, 4, []), "Downloaded 4/4");
});

// ---- the two job-handling paths a second tab and a reload take ----

test("a second tab is told the batch is someone else's, not that its own clips saved", async () => {
  // The bug this guards: a 409 used to be read as a stream error, and the page quietly followed the
  // other batch — reporting "Saved 4 clips" for clips the user in this tab had never asked for.
  const api = stubFetch({ "POST /download": json({ error: "A download is already running." }, 409) });
  try {
    const download = startDownload(CLIPS, { timer: frozenTimer() });
    assert.equal((await download.ready).status, "busy");
    assert.deepEqual(await download.promise, { status: "busy" });
  } finally {
    api.restore();
  }
});

test("a reload re-attaches to the batch still running on the server", async () => {
  const api = stubFetch({ "GET /download": json(running({ clips: [{ link: "https://medal.tv/clips/abc", file: "abc.mp4" }] })) });
  try {
    const download = watchRunningDownload({ timer: frozenTimer() });
    const ready = await download.ready;
    assert.equal(ready.status, "attached");
    assert.equal(ready.job, "j1");
    assert.equal(ready.total, 4);
    assert.equal(ready.running, true);
    assert.equal(ready.clips.length, 1, "the batch's own cards come back so the bar has tiles under it");
  } finally {
    api.restore();
  }
});

test("a reload with nothing running loads idle rather than as an error", async () => {
  const api = stubFetch({ "GET /download": json({ error: "No download is running." }, 404) });
  try {
    const download = watchRunningDownload({ timer: frozenTimer() });
    assert.equal((await download.ready).status, "idle");
    assert.deepEqual(await download.promise, { status: "idle" });
  } finally {
    api.restore();
  }
});

test("a reload that arrives after the batch already finished reports the outcome", async () => {
  const api = stubFetch({ "GET /download": json(running({ done: 3, failed: 1, running: false })) });
  try {
    const download = watchRunningDownload({ timer: frozenTimer() });
    const ready = await download.ready;
    assert.equal(ready.status, "attached");
    // `running: false` is what tells the page not to lock itself around a batch that's already over.
    assert.equal(ready.running, false);
    assert.deepEqual(await download.promise, { status: "done", ok: 3, failed: 1, saved: [], failedCards: [] });
  } finally {
    api.restore();
  }
});

test("the batch's counts come from the server, not from what this page happened to see", async () => {
  // Two polls: the batch moves from 1/4 to 4/4 between them. The page reports the second answer,
  // which is the server's own tally — a page that joined for the last clip still reports four saved.
  const api = stubFetch({
    "GET /download": [json(running({ done: 1 })), json(running({ done: 3, failed: 1, running: false }))],
  });
  try {
    const download = watchRunningDownload({ timer: steppingTimer() });
    assert.deepEqual(await download.promise, { status: "done", ok: 3, failed: 1, saved: [], failedCards: [] });
  } finally {
    api.restore();
  }
});

test("the outcome carries the clips the batch wrote, so the page can mark them downloaded", async () => {
  // The saved list is read off the snapshot's own cards — the one place the server's chosen filename
  // (with its `_2` de-dup suffixes) is visible to the page. A clip with no `savedAs` isn't listed.
  const api = stubFetch({
    "GET /download": json(
      running({
        done: 2,
        failed: 1,
        running: false,
        clips: [
          { index: 0, link: "https://medal.tv/clips/aaa", savedAs: "Clip One.mp4", savedAt: "2026-01-01T00:00:00.000Z" },
          { index: 1, link: "https://medal.tv/clips/bbb", savedAs: "Clip Two_2.mp4", savedAt: "2026-01-01T00:00:05.000Z" },
          { index: 2, link: "https://medal.tv/clips/ccc" }, // failed: never written
        ],
      }),
    ),
  });
  try {
    const download = watchRunningDownload({ timer: frozenTimer() });
    const outcome = await download.promise;
    assert.deepEqual(outcome.saved, [
      { link: "https://medal.tv/clips/aaa", savedAs: "Clip One.mp4", savedAt: "2026-01-01T00:00:00.000Z" },
      { link: "https://medal.tv/clips/bbb", savedAs: "Clip Two_2.mp4", savedAt: "2026-01-01T00:00:05.000Z" },
    ]);
  } finally {
    api.restore();
  }
});

test("a finished batch carries the clips it tried and did not write, so the page can offer a retry", async () => {
  // A done batch attempted every clip, so a card that came back without `savedAs` is a failure. The
  // whole card is handed back (not just the link) because the page rebuilds a retryable clip from it.
  const api = stubFetch({
    "GET /download": json(
      running({
        done: 1,
        failed: 1,
        running: false,
        clips: [
          { index: 0, link: "https://medal.tv/clips/aaa", url: "cdn/a", savedAs: "Clip One.mp4" },
          { index: 1, link: "https://medal.tv/clips/ccc", url: "cdn/c", title: "Clip Three" }, // failed
        ],
      }),
    ),
  });
  try {
    const download = watchRunningDownload({ timer: frozenTimer() });
    const outcome = await download.promise;
    assert.deepEqual(outcome.failedCards, [{ index: 1, link: "https://medal.tv/clips/ccc", url: "cdn/c", title: "Clip Three" }]);
  } finally {
    api.restore();
  }
});

test("a cancelled batch reports no failed cards, because its un-saved clips may never have run", async () => {
  // Only a finished batch attempted every clip. A cancelled one stopped early, so a card with no
  // `savedAs` might simply not have been reached — calling it a failure and re-offering it would lie.
  const api = stubFetch({
    "GET /download": json(
      running({
        done: 1,
        failed: 0,
        running: false,
        cancelled: true,
        clips: [
          { index: 0, link: "https://medal.tv/clips/aaa", savedAs: "Clip One.mp4" },
          { index: 1, link: "https://medal.tv/clips/ccc" }, // never reached
        ],
      }),
    ),
  });
  try {
    const download = watchRunningDownload({ timer: frozenTimer() });
    const outcome = await download.promise;
    assert.equal(outcome.failedCards, undefined);
  } finally {
    api.restore();
  }
});

test("a cancelled batch is reported as cancelled", async () => {
  const api = stubFetch({ "GET /download": json(running({ done: 2, failed: 0, running: false, cancelled: true })) });
  try {
    const download = watchRunningDownload({ timer: frozenTimer() });
    assert.deepEqual(await download.promise, { status: "cancelled", ok: 2, failed: 0, saved: [] });
  } finally {
    api.restore();
  }
});

test("a batch that never ran reports the reason rather than a count of failures", async () => {
  // "Saved 0 clips — 12 failed" hides that the output folder couldn't be written to, which is the
  // one thing the user can go and fix.
  const api = stubFetch({ "GET /download": json(running({ done: 0, failed: 12, running: false, error: "Could not create the output folder." })) });
  try {
    const download = watchRunningDownload({ timer: frozenTimer() });
    const outcome = await download.promise;
    assert.equal(outcome.message, "Could not create the output folder.");
  } finally {
    api.restore();
  }
});

test("a server that stops answering is reported as lost, not as a finished save", async () => {
  // The batch is probably still running behind a server that's gone away. Saying "Saved 0 clips"
  // would be a lie either way.
  let asked = 0;
  const download = watchRunningDownload({
    // Answers once, so the watch starts, then goes quiet — which is what a server that died
    // mid-batch looks like from here.
    fetchImpl: async () => {
      asked += 1;
      if (asked === 1) return json(running());
      throw new Error("offline");
    },
    timer: steppingTimer(),
    maxFailures: 3,
  });
  assert.deepEqual(await download.promise, { status: "lost" });
});

test("the first answer is handed to the caller before the next poll", async () => {
  // A page that reloaded mid-batch must draw the bar from the answer that found it, not wait a poll
  // interval for the poller's own first request.
  const seen = [];
  const api = stubFetch({ "GET /download": json(running({ done: 2 })) });
  try {
    watchRunningDownload({ onSnapshot: (snapshot) => seen.push(snapshot.done), timer: frozenTimer() });
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(seen, [2]);
  } finally {
    api.restore();
  }
});

test("a viewer that walks away stops asking and leaves the batch running", async () => {
  let asked = 0;
  globalThis.fetch = async () => {
    asked += 1;
    return json(running());
  };
  try {
    const download = watchRunningDownload({ timer: frozenTimer() });
    await download.ready;
    download.abandon();
    assert.equal(asked, 1, "only the answer that found the batch, then silence");
    assert.deepEqual(await download.promise, { status: "detached" });
  } finally {
    delete globalThis.fetch;
  }
});

test("cancel stops the batch on the server by its id", async () => {
  const api = stubFetch({ "GET /download": json(running({ job: "j9" })) });
  try {
    const download = watchRunningDownload({ timer: frozenTimer() });
    await download.ready;
    await download.cancel();
    assert.deepEqual(
      api.seen.map((call) => `${call.method} ${call.url}`),
      ["GET /download", "DELETE /download?job=j9"],
    );
  } finally {
    api.restore();
  }
});

test("a watching page asks the server to stop re-sending the cards it already holds", async () => {
  // The attach answer carries the whole work list, so every later poll only needs the counts. The
  // page reports how many it holds as `?seen=`, and the running batch then sends an empty `clips`.
  const api = stubFetch({
    "GET /download": [json(running({ job: "j1", count: 4 })), json(running({ job: "j1", count: 4, running: false, done: 4 }))],
  });
  try {
    const download = watchRunningDownload({ timer: steppingTimer() });
    await download.ready;
    await download.promise;
    const first = api.seen[0];
    const poll = api.seen.find((call) => call.method === "GET" && call.url.includes("seen="));
    assert.ok(!first.url.includes("seen="), "the request that attaches sends no seen, so it gets the whole list");
    assert.ok(poll, "a later poll reports how many cards the page already holds");
    assert.match(poll.url, /seen=4/);
  } finally {
    api.restore();
  }
});

test("cancel leaves the watch running so the page learns the batch stopped", async () => {
  // The terminal snapshot is the only thing that settles `promise`, and the caller is awaiting it
  // before it hands the page back. Cancelling used to stop the poll outright — which was fine when
  // the server pushed a closing line down a stream, but under polling it left the page locked on
  // "Downloading 0/4" with a Cancel button that did nothing.
  const api = stubFetch({
    "GET /download": [json(running({ job: "j9", done: 1 })), json(running({ job: "j9", done: 1, running: false, cancelled: true }))],
    "DELETE /download": json({ job: "j9", cancelled: true, total: 4, done: 1, failed: 0 }),
  });
  try {
    const download = watchRunningDownload({ timer: steppingTimer() });
    await download.ready;
    await download.cancel();
    assert.deepEqual(await download.promise, { status: "cancelled", ok: 1, failed: 0, saved: [] });
    assert.ok(
      api.seen.some((call) => call.method === "GET" && call.url.includes("job=j9")),
      "the batch is still asked about after the cancel",
    );
  } finally {
    api.restore();
  }
});

test("a Cancel pressed during the start request still stops the batch", async () => {
  // The Cancel button is live the moment the POST goes out, but the batch's id only exists once the
  // server answers. A fast click used to arrive with nothing to name and did nothing at all — the
  // batch ran on. The intent is now remembered and sent as soon as the id lands.
  let releasePost;
  const postArrives = new Promise((resolve) => (releasePost = resolve));
  const previous = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url, options = {}) => {
    const method = (options.method || "get").toUpperCase();
    const key = `${method} ${url.split("?")[0]}`;
    seen.push(key);
    if (key === "POST /download") {
      await postArrives; // hold the start open, so cancel() is called before the id exists
      return json(running({ job: "j7", total: 4 }));
    }
    if (key === "DELETE /download") return json({ job: "j7", cancelled: true, total: 4, done: 0, failed: 0 });
    throw new Error(`unexpected fetch: ${method} ${url}`);
  };
  try {
    const download = startDownload(CLIPS, { timer: frozenTimer() });
    await download.cancel(); // pressed while the POST is still in flight
    assert.ok(!seen.includes("DELETE /download"), "nothing to stop yet — the id hasn't arrived");
    releasePost(); // the server answers, the id exists
    await download.ready;
    // Give the deferred cancel (fired from `follow`) a tick to send its DELETE.
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.ok(seen.includes("DELETE /download"), "the remembered cancel is sent once the id lands");
  } finally {
    globalThis.fetch = previous;
  }
});

test("a save request carries the fields a mirrored card is drawn from", async () => {
  // The server never uses title/game/username/thumbnail to do the download. It echoes them back in
  // the snapshot, which is what lets a second tab draw the batch's cards instead of blank tiles.
  const api = stubFetch({ "POST /download": json(running({ job: "j5", total: 1 })) });
  try {
    await startDownload([
      { link: "https://medal.tv/games/minecraft/clips/abc", title: "My clip", game: "minecraft", username: "TestUser", thumbnail: "https://cdn.medal.tv/t.png", url: "https://cdn.medal.tv/a.mp4", date: "2024-05-01T12:00:00.000Z", sizeBytes: 42 },
    ], { timer: frozenTimer() });
    const sent = JSON.parse(api.seen[0].body)[0];
    assert.equal(sent.title, "My clip");
    assert.equal(sent.game, "minecraft");
    assert.equal(sent.username, "TestUser");
    assert.equal(sent.thumbnail, "https://cdn.medal.tv/t.png");
    assert.equal(sent.size, 42);
  } finally {
    api.restore();
  }
});

// ---- clipFromCard ----

test("a snapshot card becomes a clip record the page can render", () => {
  const clip = clipFromCard({
    index: 0,
    file: "a.mp4",
    title: "My clip",
    name: "my-clip",
    game: "minecraft",
    username: "TestUser",
    thumbnail: "https://cdn.medal.tv/t.png",
    link: "https://medal.tv/games/minecraft/clips/abc",
    url: "https://cdn.medal.tv/a.mp4",
    date: "2024-05-01T12:00:00.000Z",
    size: 43637588,
  });

  assert.equal(clip.title, "My clip");
  assert.equal(clip.game, "minecraft");
  assert.equal(clip.username, "TestUser");
  assert.equal(clip.thumbnail, "https://cdn.medal.tv/t.png");
  assert.equal(clip.link, "https://medal.tv/games/minecraft/clips/abc");
  assert.equal(clip.url, "https://cdn.medal.tv/a.mp4");
  assert.equal(clip.date, "2024-05-01T12:00:00.000Z");
  assert.equal(clip.sizeBytes, 43637588);
  // A batch is a list of clips the user chose, and selection is frozen while it runs — a job's cards
  // carry no `selected` field at all, so absent means chosen.
  assert.equal(clip.selected, true);

  // A card that came back *with* a size has already been asked. Marking it final is what stops the
  // summary keeping a "still counting" plus sign over a grid whose sizes are all known — and the page
  // deliberately doesn't re-probe a card that arrives sized, so nothing else would ever clear it.
  assert.equal(clip.sizeProbed, true);

  // The fields that describe work *this page* is doing must not come back: they'd claim a size probe
  // or a link pass that no longer exists.
  assert.equal(clip.sizeQueued, undefined);
  assert.equal(clip.linkWaiting, undefined);
  assert.equal(clip.linkFailed, false);
});

test("a card whose size was never learned is still open", () => {
  // The other half of the plus sign: a card with no size must *not* be marked final, or the summary
  // would claim its totals were settled while a probe is still owed.
  const clip = clipFromCard({ link: "https://medal.tv/clips/abc", url: "https://cdn.medal.tv/a.mp4" });
  assert.equal(clip.sizeBytes, 0);
  assert.equal(clip.sizeProbed, false);
});

test("a stored card carries back the selection the user left it in", () => {
  // A saved collection is the user's working list, so unticking a clip has to survive a reload. A
  // job's cards have no `selected` field (see the test above); a stored card does.
  const off = clipFromCard({ link: "https://medal.tv/clips/abc", selected: false });
  const on = clipFromCard({ link: "https://medal.tv/clips/abc", selected: true });
  assert.equal(off.selected, false);
  assert.equal(on.selected, true);
});

test("a card missing fields still becomes a usable clip", () => {
  const clip = clipFromCard({ index: 0, file: "a.mp4" });
  assert.deepEqual(clip, {
    title: "",
    name: "",
    game: "",
    username: "",
    thumbnail: "",
    link: "",
    url: "",
    date: null,
    sizeBytes: 0,
    sizeProbed: false,
    linkFailed: false,
    selected: true,
  });
});

// ---- partitionFailed ----

test("failed cards whose grid clip is fine are offered back as that same clip", () => {
  // The grid clip is returned (not a rebuild) so a successful retry is stamped onto the card the user
  // is looking at. Matching is by clip id, so a differently-spelled link still finds its clip.
  const grid = [{ link: "https://medal.tv/clips/aaa", url: "cdn/a", title: "A" }];
  const cards = [{ link: "https://medal.tv/u/x/clips/aaa", url: "cdn/a" }];
  const { retryable, permanent } = partitionFailed(grid, cards);
  assert.equal(retryable.length, 1);
  assert.equal(retryable[0], grid[0]);
  assert.equal(permanent, 0);
});

test("a clip Medal refused outright is counted as permanent, not offered", () => {
  // `linkFailed` is the one permanent failure (see app/resolve.js); re-saving it is a guaranteed
  // second failure, so it's excluded from the retry set and reported separately.
  const grid = [{ link: "https://medal.tv/clips/aaa", linkFailed: true }];
  const cards = [{ link: "https://medal.tv/clips/aaa" }];
  const { retryable, permanent } = partitionFailed(grid, cards);
  assert.deepEqual(retryable, []);
  assert.equal(permanent, 1);
});

test("a failed card whose clip left the grid is rebuilt from the card so it can still be retried", () => {
  // The grid may have moved on since the batch ran. The snapshot card carries the link, url and
  // metadata, so a retry is still possible — rebuilt via clipFromCard.
  const cards = [{ link: "https://medal.tv/clips/zzz", url: "cdn/z", title: "Gone" }];
  const { retryable, permanent } = partitionFailed([], cards);
  assert.equal(retryable.length, 1);
  assert.equal(retryable[0].link, "https://medal.tv/clips/zzz");
  assert.equal(retryable[0].url, "cdn/z");
  assert.equal(permanent, 0);
});

test("a transient failure (link present, not marked failed) is retryable", () => {
  const grid = [{ link: "https://medal.tv/clips/aaa", linkFailed: false }];
  const cards = [{ link: "https://medal.tv/clips/aaa" }];
  const { retryable, permanent } = partitionFailed(grid, cards);
  assert.equal(retryable.length, 1);
  assert.equal(permanent, 0);
});
