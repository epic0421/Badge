import { test } from "node:test";
import assert from "node:assert/strict";

import { clipFromCard, progressLabel, startDownload, watchRunningDownload } from "../../public/js/app/download.js";
import { localTimeZone } from "../../shared/timezone.js";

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
    seen.push({ method, url, body: options.body, headers: options.headers });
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

const CLIPS = [{ link: "https://medal.tv/clips/abc", title: "A clip", url: "https://cdn.medal.tv/a.mp4" }];

const running = (over = {}) => ({ job: "j1", total: 4, done: 1, failed: 0, running: true, active: [], clips: [], ...over });

// ---- progressLabel ----

test("the caption names the .mp4 filename rather than the title", () => {
  // A clip that has just started carries both the raw title (`name`) and the saved filename
  // (`file`). The caption must pick `file`: preferring the title makes it change the moment bytes
  // start flowing, because a clip reporting bytes carries only `file` — that flip is the pop-in.
  const start = { index: 0, name: "Minecraft EpicOOF", file: "Minecraft_EpicOOF.mp4", status: "start" };
  assert.equal(progressLabel(0, 4, [start]), "Downloading 0/4 — Minecraft_EpicOOF.mp4");

  const progress = { index: 0, file: "Minecraft_EpicOOF.mp4", status: "progress", bytes: 1024, total: 4096 };
  assert.equal(progressLabel(0, 4, [progress]), "Downloading 0/4 — Minecraft_EpicOOF.mp4 · 1.0 KB of 4.0 KB");
});

test("the caption says how far into the file being written the bytes have got", () => {
  // The status line above counts the batch and its bytes; the bar's own line is where the *current
  // file's* byte count belongs, because that's what you check when a bar looks like it's stopped.
  const task = { index: 0, file: "a.mp4", bytes: 5 * 1024 * 1024, total: 20 * 1024 * 1024 };
  assert.equal(progressLabel(2, 9, [task]), "Downloading 2/9 — a.mp4 · 5.0 MB of 20 MB");
});

test("the caption leaves the bytes out until the CDN has answered with a size", () => {
  // A clip that has only just started has no `total`. "0 B of 0 B" is a worse guess than silence.
  assert.doesNotMatch(progressLabel(0, 1, [{ index: 0, file: "a.mp4", bytes: 0 }]), /0 B/);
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
    assert.deepEqual(await download.promise, { status: "done", ok: 3, failed: 1 });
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
    assert.deepEqual(await download.promise, { status: "done", ok: 3, failed: 1 });
  } finally {
    api.restore();
  }
});

test("the outcome carries no saved list, because the server moves the clips itself", async () => {
  // The page used to read the batch's saved clips off the snapshot and stamp its own cards with them.
  // It can't be the one to say a clip has been saved: the server moves the card out of the queue and
  // into the done list as each file lands, so a page that also moved it would be a second copy of the
  // same decision, and the two disagree the moment a tab is closed mid-batch. The counts are the
  // snapshot's business; which list a clip is in is the queue's.
  const api = stubFetch({
    "GET /download": json(
      running({
        done: 2,
        failed: 1,
        running: false,
        clips: [
          { index: 0, link: "https://medal.tv/clips/aaa", savedAs: "Clip One.mp4", savedAt: "2026-01-01T00:00:00.000Z" },
          { index: 1, link: "https://medal.tv/clips/bbb", savedAs: "Clip Two_2.mp4", savedAt: "2026-01-01T00:00:05.000Z" },
          { index: 2, link: "https://medal.tv/clips/ccc", failed: true, failedMessage: "CDN responded 403" },
        ],
      }),
    ),
  });
  try {
    const download = watchRunningDownload({ timer: frozenTimer() });
    const outcome = await download.promise;
    assert.equal(outcome.ok, 2, "the counts still come through");
    assert.equal("saved" in outcome, false, "the saved list is not the outcome's business");
  } finally {
    api.restore();
  }
});

test("a finished batch's snapshots carry no retry list, because the server keeps the queue", async () => {
  // The clips a batch failed to write used to be read off the snapshots this page happened to be
  // watching — which meant a tab that reloaded mid-batch, or one that was closed before the batch
  // ended, had nothing to show. A failed clip stays in the queue now, marked, so the server's queue is
  // the answer and the snapshot carries counts and marks and nothing else.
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
    assert.equal(outcome.failed, 1, "the count still comes through");
    assert.equal("failedCards" in outcome, false, "the cards themselves are not the snapshot's business");
  } finally {
    api.restore();
  }
});

test("a cancelled batch is reported as cancelled", async () => {
  const api = stubFetch({ "GET /download": json(running({ done: 2, failed: 0, running: false, cancelled: true })) });
  try {
    const download = watchRunningDownload({ timer: frozenTimer() });
    assert.deepEqual(await download.promise, { status: "cancelled", ok: 2, failed: 0 });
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
    assert.deepEqual(await download.promise, { status: "cancelled", ok: 1, failed: 0 });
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

test("a save names the browser's zone, by name", async () => {
  // The header used to carry `getTimezoneOffset()`'s minutes, which is a fact about one moment: it
  // was an hour out for half the year in every zone that changes its clocks. The server needs the
  // zone itself so it can name a July clip and a December clip correctly.
  const api = stubFetch({ "POST /download": json(running({ job: "j6", total: 1 })) });
  try {
    await startDownload(CLIPS, { timer: frozenTimer() });
    const headers = api.seen[0].headers ?? {};
    const zone = headers["x-badge-tz"];
    assert.equal(typeof zone, "string", "the zone must travel as a header");
    // Not a slash check: a runtime genuinely in UTC answers "UTC", which is a real zone name and has
    // no slash. What matters is that it's the zone's *name* — so it can't be the minute figure the
    // header used to carry, and the server's own validation accepts it.
    assert.doesNotMatch(zone, /^[-+]?\d+$/, "not a minute offset");
    assert.equal(zone, localTimeZone(), "the header carries this runtime's zone name");
    // And it's a zone this runtime actually recognises — the same check the server runs.
    assert.ok(
      (() => {
        try {
          new Intl.DateTimeFormat("en-US", { timeZone: zone });
          return true;
        } catch {
          return false;
        }
      })(),
      `${zone} is not a zone the server would accept`,
    );
  } finally {
    api.restore();
  }
});

test("a save sends no filename, because the server builds it", async () => {
  // The page used to name every clip and hand the name over. It can't any more: the batch may finish
  // with this tab closed, so the settings that decide the name have to be the server's.
  const api = stubFetch({ "POST /download": json(running({ job: "j7", total: 1 })) });
  try {
    await startDownload(CLIPS, { timer: frozenTimer() });
    const sent = JSON.parse(api.seen[0].body)[0];
    assert.equal(sent.name, undefined, "no name in the body");
    assert.equal(sent.title, "A clip", "the title still travels, for the mirrored cards");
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
  // A card that still carries the old `name` field — one stored before the names moved to the server,
  // or a scripted client — has it dropped rather than carried onto the clip.
  assert.equal(clip.name, undefined);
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
  // or a link walk that no longer exists.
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
    game: "",
    username: "",
    thumbnail: "",
    link: "",
    url: "",
    date: null,
    sizeBytes: 0,
    // The card's position in the batch, which is also the key the snapshot's `active` list uses — so
    // a row can only show "this clip is at 40%" if the clip knows it is clip 0.
    index: 0,
    sizeProbed: false,
    linkFailed: false,
    selected: true,
  });
});

test("a stored card has no index, so its row can't claim to be downloading", () => {
  // Only a batch's cards carry a position. A stored collection card has none, and a clip that picked
  // one up anyway would match against a running batch's `active` list and show a percentage for a
  // download that isn't its own.
  const clip = clipFromCard({ file: "a.mp4", title: "A" });
  assert.equal("index" in clip, false);
});
