import { test } from "node:test";
import assert from "node:assert/strict";

import { startAdd, watchRunningAdd } from "../../public/js/app/add.js";

// One fetch runs on the server's clock now, so everything the page does with it is asking and looking.
// These are the cases the four per-stage watchers each used to pin, gathered onto the one module that
// replaced them: what a page is told when it starts a fetch, what it's told when it merely finds one,
// what a Cancel means before there's a job to name, and what happens when the page walks away.
//
// The ownership question the old `lib/job-claim.js` answered is gone on purpose — a fetch is one shared
// job and any tab may stop it — but the *reporting* that question rested on is still load-bearing. A
// bare `GET` must report no `joined` at all rather than a `false` it invented, because the server
// cannot tell a reload from a second tab, and a page that reads that silence as "you started this" is
// a page that stops another tab's fetch.

const CLIP_A = "https://medal.tv/games/medal/clips/aAAAAAAAAAAAAAAAA";
const CLIP_B = "https://medal.tv/games/medal/clips/bBBBBBBBBBBBBBBBB";

const json = (value, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

const card = (link) => ({
  link,
  url: "https://cdn.medal.tv/video.mp4",
  title: "A clip",
  username: "exampleuser",
  game: "Medal",
  date: "2026-01-01T00:00:00.000Z",
  thumbnail: "",
});

/** A fetch that has read two links and is still going. */
const running = (over = {}) => ({
  job: "j1",
  state: "running",
  running: true,
  phase: "reading",
  total: 2,
  read: 2,
  added: 2,
  failed: 0,
  dropped: 0,
  urlsFailed: 0,
  urlsPending: 1,
  sizesPending: 1,
  urlsTotal: 2,
  sizesTotal: 2,
  events: [{ link: CLIP_A, clip: card(CLIP_A) }, { link: CLIP_B, clip: card(CLIP_B) }],
  seen: 2,
  ...over,
});

/** A timer that never fires, so a test can read `ready` without leaving a watch running. */
const frozenTimer = () => ({ set: () => ({}), clear: () => {} });
/** A timer that fires on the next tick, for the cases that need the watch to actually poll. */
const stepping = { set: (fn) => setTimeout(fn, 0), clear: (handle) => clearTimeout(handle) };

function stubFetch(handler) {
  const previous = globalThis.fetch;
  const asked = [];
  globalThis.fetch = async (url, options = {}) => {
    const method = (options.method || "get").toUpperCase();
    asked.push(`${method} ${url}`);
    const result = handler({ method, url, options });
    return (result instanceof Promise ? await result : result) ?? json(running());
  };
  return { asked, restore: () => (globalThis.fetch = previous) };
}

const body = (options) => JSON.parse(options.body);

// ---- what a caller is told ----

test("a POST that started the fetch is told so", async () => {
  const { restore } = stubFetch(() => json(running({ joined: false })));
  try {
    const ready = await startAdd([CLIP_A], { timer: frozenTimer() }).ready;
    assert.equal(ready.status, "attached");
    assert.equal(ready.joined, false);
    assert.equal(ready.job, "j1");
    assert.equal(ready.running, true);
  } finally {
    restore();
  }
});

test("a POST that joined a running fetch is told so", async () => {
  // The page still draws the fetch it joined — it just didn't start it, and says so differently.
  const { restore } = stubFetch(() => json(running({ joined: true })));
  try {
    const ready = await startAdd([CLIP_A], { timer: frozenTimer() }).ready;
    assert.equal(ready.joined, true);
  } finally {
    restore();
  }
});

test("a bare GET reports no `joined` at all, rather than a misleading false", async () => {
  // The server cannot tell a reloading tab from a second one, so it doesn't answer the question here.
  // Turning that silence into `false` is what would let a second tab believe it started the fetch.
  const { restore } = stubFetch(() => json(running()));
  try {
    const ready = await watchRunningAdd({ timer: frozenTimer() }).ready;
    assert.equal(ready.status, "attached");
    assert.equal(ready.joined, undefined, "the server's silence must survive as silence");
  } finally {
    restore();
  }
});

test("a POST body is the links, and the flags only when they were asked for", async () => {
  let sent;
  const { restore } = stubFetch(({ options }) => {
    if (options.method?.toUpperCase() === "POST") sent = body(options);
    return json(running());
  });
  try {
    await startAdd([CLIP_A], { timer: frozenTimer() }).ready;
    assert.deepEqual(sent, { links: [CLIP_A] }, "a plain paste carries no flags");

    await startAdd([CLIP_B], { timer: frozenTimer(), force: true, sweep: true }).ready;
    assert.deepEqual(sent, { links: [CLIP_B], force: true, sweep: true }, "both flags ride together");
  } finally {
    restore();
  }
});

test("a fetch the server refused is reported, not left hanging", async () => {
  // 503 while the server is stopping, and 400 for a body it can't use, both arrive as a message.
  // Settling `ready` but not `promise` would leave the page holding a fetch that never reports.
  const { restore } = stubFetch(() => json({ error: "This server is stopping. Try again once it has restarted." }, 503));
  try {
    const handle = startAdd([CLIP_A], { timer: frozenTimer() });
    const ready = await handle.ready;
    assert.equal(ready.status, "error");
    assert.match(ready.message, /stopping/);
    assert.equal((await handle.promise).status, "error");
  } finally {
    restore();
  }
});

test("a server that doesn't answer at all is an error, not a hang", async () => {
  const { restore } = stubFetch(() => {
    throw new TypeError("fetch failed");
  });
  try {
    const handle = startAdd([CLIP_A], { timer: frozenTimer() });
    assert.equal((await handle.ready).status, "error");
    assert.equal((await handle.promise).status, "error");
  } finally {
    restore();
  }
});

test("links that were all already fetched are an answer, not a failure", async () => {
  // `nothingNew` is a real answer about real links; a bare `idle` would be the same shape as "I have
  // no job", which is a different sentence and gets drawn differently.
  let pastes = 0;
  const { restore } = stubFetch(({ method }) => {
    if (method !== "POST") return json(running());
    pastes += 1;
    return json(pastes === 1 ? { idle: true, nothingNew: true, running: false } : { idle: true, running: false });
  });
  try {
    const ready = await startAdd([CLIP_A], { timer: frozenTimer() }).ready;
    assert.equal(ready.status, "attached");
    assert.equal(ready.nothingNew, true);
    assert.equal((await startAdd([CLIP_A], { timer: frozenTimer() }).ready).nothingNew, false, "a bare idle isn't 'nothing new'");
  } finally {
    restore();
  }
});

// ---- a page that reopens onto a fetch it missed ----

test("a fetch that's already over is reported once and settles without polling", async () => {
  // A fetch that finished between this tab closing and coming back is not "nothing running": the
  // counts are the only way this page can still tell the user what it found while it was away.
  const { restore, asked } = stubFetch(() => json(running({ state: "finished", running: false, added: 9 })));
  try {
    const handle = watchRunningAdd({ timer: frozenTimer() });
    const ready = await handle.ready;
    assert.equal(ready.running, false, "the page is told there's nothing left to watch");
    assert.deepEqual(await handle.promise, {
      status: "finished",
      total: 2,
      read: 2,
      added: 9,
      failed: 0,
      dropped: 0,
      urlsFailed: 0,
      stopped: "",
      error: "",
      cancelled: false,
    });
    assert.deepEqual(asked, ["GET /add"], "a finished fetch is answered once, not polled");
  } finally {
    restore();
  }
});

test("a fetch that was cancelled is reported as cancelled, not as a success", async () => {
  // A cancelled fetch ends its poll exactly like a completed one, so the job's own `state` is the only
  // thing telling them apart — without it, a page that stopped a fetch congratulates the user.
  const { restore } = stubFetch(() => json(running({ state: "cancelled", running: false })));
  try {
    const outcome = await watchRunningAdd({ timer: frozenTimer() }).promise;
    assert.equal(outcome.cancelled, true);
  } finally {
    restore();
  }
});

test("a fetch that stopped at a limit carries the reason through to the caller", async () => {
  // "Stopped at the clip limit" and "stopped at the time limit" are different sentences about the
  // clips that never got answered, and only the job knows which one it hit.
  const { restore } = stubFetch(() => json(running({ state: "stopped", running: false, stopped: "count" })));
  try {
    assert.equal((await watchRunningAdd({ timer: frozenTimer() }).promise).stopped, "count");
  } finally {
    restore();
  }
});

test("the first snapshot is handed to the page, so the bar can be drawn at once", async () => {
  const seen = [];
  const { restore } = stubFetch(() => json(running()));
  try {
    const handle = watchRunningAdd({ timer: frozenTimer(), onSnapshot: (snapshot) => seen.push(snapshot) });
    await handle.ready;
    assert.equal(seen.length, 1);
    assert.equal(seen[0].phase, "reading");
    assert.equal(seen[0].events.length, 2);
  } finally {
    restore();
  }
});

// ---- cancel ----

test("a Cancel pressed during the start request still stops the fetch", async () => {
  // The button is live the moment the page asks, but the id only exists once the server answers, so a
  // fast click used to be dropped and the fetch ran on with the button stuck on "Stopping…".
  let releasePost;
  const postArrives = new Promise((resolve) => (releasePost = resolve));
  const previous = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url, options = {}) => {
    const method = (options.method || "get").toUpperCase();
    const key = `${method} ${url.split("?")[0]}`;
    seen.push(key);
    if (key === "POST /add") {
      await postArrives;
      return json(running({ job: "j7", joined: false }));
    }
    if (key === "DELETE /add") return json(running({ job: "j7", state: "cancelled", running: false }));
    return json(running({ job: "j7", state: "cancelled", running: false }));
  };
  try {
    const handle = startAdd([CLIP_A, CLIP_B], { timer: stepping });
    handle.cancel(); // pressed while the POST is still in flight
    assert.ok(!seen.includes("DELETE /add"), "nothing to stop yet — the id hasn't arrived");
    releasePost();
    await handle.ready;
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.ok(seen.includes("DELETE /add"), "the remembered cancel is sent once the id lands");
    assert.equal((await handle.promise).status, "finished");
  } finally {
    globalThis.fetch = previous;
  }
});

test("a cancel keeps watching, so the page learns the fetch stopped", async () => {
  // The terminal snapshot is the only thing that settles `promise`; stopping the poll at the same moment
  // as the DELETE would leave the caller awaiting forever and the bar stuck up.
  let polls = 0;
  const { restore, asked } = stubFetch(({ method }) => {
    if (method === "DELETE") return json(running({ state: "cancelled", running: false, added: 1 }));
    polls += 1;
    // The first ask is the one that found the fetch; the one after the cancel is the answer that ends it.
    return json(running({ state: polls === 1 ? "running" : "cancelled", running: polls === 1, added: 1 }));
  });
  try {
    const handle = watchRunningAdd({ timer: stepping });
    await handle.ready;
    handle.cancel();
    const outcome = await handle.promise;
    assert.equal(outcome.status, "finished");
    assert.equal(outcome.added, 1, "the page reports where the fetch really stopped");
    assert.ok(asked.some((call) => call.startsWith("GET") && call.includes("job=j1")), "still asked about after the cancel");
  } finally {
    restore();
  }
});

test("a cancel asks again at once, rather than whenever the next poll happens to land", async () => {
  // The button reads "Stopping…" until a snapshot says otherwise, and the next scheduled poll could be
  // a full interval away.
  let immediate = 0;
  let polls = 0;
  const timer = {
    set: (fn, ms) => {
      if (ms === 0) immediate += 1;
      return setTimeout(fn, 0);
    },
    clear: (handle) => clearTimeout(handle),
  };
  const { restore } = stubFetch(({ method }) => {
    if (method === "DELETE") return json(running({ state: "cancelled", running: false }));
    polls += 1;
    return json(running({ state: polls === 1 ? "running" : "cancelled", running: polls === 1 }));
  });
  try {
    const handle = watchRunningAdd({ timer });
    await handle.ready;
    const before = immediate;
    handle.cancel();
    const outcome = await handle.promise;
    assert.equal(outcome.status, "finished");
    assert.ok(immediate > before, "the cancel is followed by an immediate ask");
  } finally {
    restore();
  }
});

// ---- walking away ----

test("abandon stops the asking without touching the fetch", async () => {
  // A page that has been cleared, or is showing a different grid, must stop drawing a fetch it no
  // longer owns — but the fetch keeps going, because its clips land in the stored grid regardless.
  const { restore, asked } = stubFetch(() => json(running()));
  try {
    const handle = watchRunningAdd({ timer: stepping });
    await handle.ready;
    handle.abandon();
    assert.equal((await handle.promise).status, "detached");
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.ok(!asked.some((call) => call.startsWith("DELETE")), "the fetch is left running");
    const polls = asked.filter((call) => call.startsWith("GET")).length;
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(asked.filter((call) => call.startsWith("GET")).length, polls, "and the asking stopped");
  } finally {
    restore();
  }
});

test("abandon settles both promises, so a boot that awaits it can't hang", async () => {
  // The boot sequence awaits the resumed fetch, so a "Clear queue" mid-resume that settled only
  // `promise` would stall the page's startup on a `ready` that can never answer.
  const { restore } = stubFetch(() => json(running()));
  try {
    const handle = watchRunningAdd({ timer: stepping });
    handle.abandon(); // before the first answer has even come back
    assert.equal((await handle.ready).status, "detached");
    assert.equal((await handle.promise).status, "detached");
  } finally {
    restore();
  }
});

test("a snapshot that lands after the page has moved on is not drawn", async () => {
  let release;
  const held = new Promise((resolve) => (release = resolve));
  const seen = [];
  const { restore } = stubFetch(() => held.then(() => json(running())));
  try {
    const handle = watchRunningAdd({ timer: stepping, onSnapshot: (snapshot) => seen.push(snapshot) });
    handle.abandon();
    release();
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(seen, [], "the late snapshot is discarded rather than drawn");
  } finally {
    restore();
  }
});

// ---- polling with `seen` ----

test("each poll reports how many answers the page has, so the server sends only the rest", async () => {
  let polls = 0;
  const { restore, asked } = stubFetch(() => {
    polls += 1;
    return json(running({ state: polls >= 3 ? "finished" : "running", running: polls < 3, seen: polls + 2 }));
  });
  try {
    const handle = watchRunningAdd({ timer: stepping });
    await handle.promise;
    const gets = asked.filter((call) => call.startsWith("GET"));
    assert.ok(gets[0].endsWith("/add"), "the first ask names no job and no count");
    assert.ok(gets.some((call) => call.includes("seen=3")), "the page echoes back what it has applied");
    assert.ok(gets.some((call) => call.includes("job=j1")), "and the job it was told about");
  } finally {
    restore();
  }
});

test("a poll that gets no answer is retried, and gives up rather than watching forever", async () => {
  // The job is on the server's clock and is probably fine, so one dropped request is nothing. Eight in
  // a row is a server that's gone for good, and a page stuck around a job it can't ask about is a page
  // whose Cancel button has stopped working.
  let asks = 0;
  const { restore } = stubFetch(() => {
    asks += 1;
    if (asks === 1) return json(running());
    throw new TypeError("fetch failed");
  });
  try {
    const handle = watchRunningAdd({ timer: stepping, maxFailures: 3 });
    await handle.ready;
    assert.equal((await handle.promise).status, "lost");
    assert.equal(asks, 4, "the first answer, then three tries before the page gives up");
  } finally {
    restore();
  }
});

// ---- adding to a fetch that's already running ----

test("appending clips joins the fetch this page is following, and paints what it resolved", async () => {
  const seen = [];
  let sent;
  const { restore } = stubFetch(({ method, options }) => {
    if (method === "POST") {
      sent = body(options);
      return json(running({ job: "j1", added: 3, events: [{ link: CLIP_A, clip: card(CLIP_A) }], seen: 3 }));
    }
    return json(running());
  });
  try {
    const handle = watchRunningAdd({ timer: frozenTimer(), onSnapshot: (snapshot) => seen.push(snapshot) });
    await handle.ready;
    const polls = seen.length;
    await handle.append([CLIP_B]);
    assert.deepEqual(sent, { links: [CLIP_B] }, "an append names the clips and nothing else");
    assert.equal(seen.length, polls + 1, "the append's answer is drawn");
    assert.equal(seen[seen.length - 1].added, 3);
  } finally {
    restore();
  }
});

test("an older poll cannot rewind a newer append cursor", async () => {
  const seen = [];
  let pollAsk;
  let releasePoll;
  let gets = 0;
  const timer = {
    set: (fn) => {
      pollAsk = fn;
      return 1;
    },
    clear: () => {},
  };
  const { restore } = stubFetch(({ method }) => {
    if (method === "POST") {
      return json(running({ job: "j1", added: 3, events: [{ link: CLIP_B, clip: card(CLIP_B) }], seen: 3 }));
    }
    gets += 1;
    if (gets === 1) return json(running({ seen: 2 }));
    return new Promise((resolve) => {
      releasePoll = () => resolve(json(running({ seen: 1, events: [{ link: CLIP_A, url: "" }], added: 1 })));
    });
  });
  const handle = watchRunningAdd({ timer, onSnapshot: (snapshot) => seen.push(snapshot) });
  try {
    await handle.ready;
    assert.equal(typeof pollAsk, "function");
    pollAsk();
    for (let i = 0; i < 20 && !releasePoll; i++) await new Promise((resolve) => setImmediate(resolve));
    assert.equal(typeof releasePoll, "function");
    await handle.append([CLIP_B]);
    releasePoll();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(seen.map((snapshot) => snapshot.seen), [2, 3], "the lower cursor is ignored");
  } finally {
    handle.abandon();
    restore();
  }
});

test("an append that starts a different fetch is ignored rather than followed", async () => {
  // The server forgot this page's fetch and started another. That watch is somebody else's to follow —
  // this page's clips are in it all the same, and its own poll will show whatever comes of it.
  const seen = [];
  const { restore } = stubFetch(({ method }) =>
    method === "POST" ? json(running({ job: "j2" })) : json(running({ job: "j1" })),
  );
  try {
    const handle = watchRunningAdd({ timer: frozenTimer(), onSnapshot: (snapshot) => seen.push(snapshot) });
    await handle.ready;
    const polls = seen.length;
    await handle.append([CLIP_B]);
    assert.equal(seen.length, polls, "another fetch's answer is not drawn over this one");
  } finally {
    restore();
  }
});

test("appending nothing asks for nothing", async () => {
  const { restore, asked } = stubFetch();
  try {
    const handle = watchRunningAdd({ timer: frozenTimer() });
    await handle.ready;
    await handle.append([]);
    assert.ok(!asked.some((call) => call.startsWith("POST")), "an empty append is not a request");
  } finally {
    restore();
  }
});

test("an append after the page has moved on is dropped", async () => {
  const { restore, asked } = stubFetch();
  try {
    const handle = watchRunningAdd({ timer: frozenTimer() });
    await handle.ready;
    handle.abandon();
    await handle.append([CLIP_B]);
    assert.ok(!asked.some((call) => call.startsWith("POST")));
  } finally {
    restore();
  }
});

test("a sweep asks the server to finish what its own grid owes, naming no clip", async () => {
  // The page has no idea which cards are missing a disguised link or an unmeasured size; the server can
  // read its own grid for free, so the page just asks.
  let sent;
  const { restore } = stubFetch(({ method, options }) => {
    if (method === "POST") {
      sent = body(options);
      return json({ idle: true, running: false });
    }
    return json(running());
  });
  try {
    const handle = watchRunningAdd({ timer: frozenTimer() });
    await handle.ready;
    await handle.sweep();
    assert.deepEqual(sent, { links: [], sweep: true }, "an empty link list plus the sweep flag");
  } finally {
    restore();
  }
});

test("a sweep that joins another fetch is not adopted", async () => {
  const seen = [];
  const { restore } = stubFetch(({ method }) =>
    method === "POST" ? json(running({ job: "j2" })) : json(running({ job: "j1" })),
  );
  try {
    const handle = watchRunningAdd({ timer: frozenTimer(), onSnapshot: (snapshot) => seen.push(snapshot) });
    await handle.ready;
    const polls = seen.length;
    await handle.sweep();
    assert.equal(seen.length, polls);
  } finally {
    restore();
  }
});

// ---- appending to a fetch this page is already following ----

test("an append that joins the watched fetch reports ok and draws the answer", async () => {
  const seen = [];
  const { restore } = stubFetch(({ method }) => json(running({ job: "j1" })));
  try {
    const handle = watchRunningAdd({ timer: frozenTimer(), onSnapshot: (s) => seen.push(s) });
    await handle.ready;
    const polls = seen.length;

    const outcome = await handle.append([CLIP_A], { force: true });
    assert.equal(outcome.status, "ok");
    assert.equal(seen.length, polls + 1, "the answer was drawn");
  } finally {
    restore();
  }
});

test("an append the server refused is reported, because the caller has already changed the page", async () => {
  // "Ask again" clears the card's refusal before it asks, so a caller that isn't told the ask went
  // nowhere leaves a card that looks queued and isn't. Swallowing the 503 is the bug.
  const { restore } = stubFetch(({ method }) =>
    method === "POST" ? json({ error: "This server is stopping. Try again once it has restarted." }, 503) : json(running()),
  );
  try {
    const handle = watchRunningAdd({ timer: frozenTimer() });
    await handle.ready;
    const outcome = await handle.append([CLIP_A], { force: true });
    assert.equal(outcome.status, "error");
    assert.match(outcome.message, /stopping/);
  } finally {
    restore();
  }
});

test("an append that reached no job says so, rather than going quiet", async () => {
  const { restore } = stubFetch(({ method }) => (method === "POST" ? json({ idle: true, running: false }) : json(running())));
  try {
    const handle = watchRunningAdd({ timer: frozenTimer() });
    await handle.ready;
    const outcome = await handle.append([CLIP_A], { force: true });
    assert.equal(outcome.status, "idle");
    assert.ok(outcome.message, "and it carries a sentence the page can show");
  } finally {
    restore();
  }
});

test("an append that landed in a different fetch says so, so the page can start watching that one", async () => {
  // The race the button invites: the watched fetch ends between the click and the answer, and the
  // server puts the clip in whichever fetch is running now. Reporting `ok` here would leave the page
  // drawing a job that can never move again.
  const { restore } = stubFetch(({ method }) => json(running({ job: method === "POST" ? "j2" : "j1" })));
  try {
    const handle = watchRunningAdd({ timer: frozenTimer() });
    await handle.ready;
    const outcome = await handle.append([CLIP_A], { force: true });
    assert.equal(outcome.status, "new-job");
  } finally {
    restore();
  }
});
