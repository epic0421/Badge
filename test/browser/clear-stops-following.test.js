import { test } from "node:test";
import assert from "node:assert/strict";

import { createFetchFlow } from "../../public/js/app/fetch-flow.js";
import { state } from "../../public/js/app/state.js";
import { createStore } from "../../public/js/lib/store.js";

// "Clear queue" empties the server's grid, but for a profile read that's only half of it: a scrape's
// clips reach the queue because a *page* put them there (see `watchScrape` in
// public/js/app/fetch-flow.js), so any tab still following one will put back what the user deleted —
// and the tab that pressed the button is usually not the tab that started the read.
//
// The server cancels the job and empties its snapshot, but a snapshot the tab asked for a moment ago
// can still be on its way back, and the page has to refuse it. That refusal is `queueDropped`, and it
// has to be a flag rather than the absence of a handle: the flow only decides what to do with a job
// once `ready` has answered, which is a step *after* an answer that already landed.
//
// These drive the real flow over a stubbed server with a clock the test turns by hand, because every
// interesting case here is a race between a clear and a poll, and a test that waits on the real
// 1.5-second poll interval is a test nobody runs.

const PROFILE = "https://medal.tv/u/example";
const CLIP_A = "https://medal.tv/games/medal/clips/aAAAAAAAAAAAAAAAA";
const CLIP_B = "https://medal.tv/games/medal/clips/bBBBBBBBBBBBBBBBB";

const record = (link) => ({
  link,
  url: "https://cdn.medal.tv/video.mp4",
  title: "A clip",
  username: "exampleuser",
  game: "Medal",
  date: "2026-01-01T00:00:00.000Z",
  thumbnail: "",
});

const json = (value) =>
  new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });

const memoryStorage = () => {
  const map = new Map();
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => map.set(key, value),
    removeItem: (key) => map.delete(key),
  };
};

/**
 * A clock the test advances itself.
 *
 * Only `setTimeout`/`clearTimeout` are replaced — the poller's default timer reads them at the moment
 * it's built — so a test that needs a real wait must restore the clock first. `setImmediate` is left
 * alone, which is what `tick()` uses to drain the promise chains a fetch answer sets off.
 */
function fakeClock() {
  const previous = { set: globalThis.setTimeout, clear: globalThis.clearTimeout };
  let next = 1;
  let due = [];
  globalThis.setTimeout = (fn, ms) => {
    const timer = { id: next++, fn, ms };
    due.push(timer);
    return timer.id;
  };
  globalThis.clearTimeout = (id) => {
    due = due.filter((timer) => timer.id !== id);
  };
  return {
    restore: () => {
      globalThis.setTimeout = previous.set;
      globalThis.clearTimeout = previous.clear;
    },
    /** Runs every callback scheduled so far, newest-first scheduling included. */
    async advance() {
      const batch = due;
      due = [];
      for (const timer of batch) timer.fn();
      await tick();
    },
    scheduled: () => due.length,
  };
}

/** Lets the microtasks a resolved fetch answer sets off run to exhaustion. */
const tick = async () => {
  for (let i = 0; i < 12; i++) await new Promise((resolve) => setImmediate(resolve));
};

/**
 * A server that answers `/profile` and `/lookup` from queues the test fills, and records the writes.
 *
 * An answer may be a promise, which is how a poll is left hanging mid-air: the request has gone out,
 * and the test decides when — and whether — it comes back. That's the whole shape of the bug.
 */
function stubServer() {
  const previous = globalThis.fetch;
  const asked = [];
  const writes = [];
  const profileAnswers = [];
  const lookupAnswers = [];

  globalThis.fetch = async (url, options = {}) => {
    const method = (options.method || "GET").toUpperCase();
    const pathname = url.split("?")[0];
    asked.push(`${method} ${url}`);

    if (method === "POST" && pathname === "/profile") {
      return json(await (profileAnswers.shift() ?? running("p1", [])));
    }
    if (method === "GET" && pathname === "/profile") {
      return json(await (profileAnswers.shift() ?? idleProfile()));
    }
    if (method === "DELETE" && pathname === "/profile") {
      return json({ job: "p1", state: "cancelled", running: false, count: 0, clips: [], newClips: [] });
    }
    if (method === "POST" && pathname === "/lookup") {
      return json(await (lookupAnswers.shift() ?? finishedLookup([])));
    }
    if (method === "GET" && pathname === "/lookup") {
      return json(await (lookupAnswers.shift() ?? idleLookup()));
    }
    if (method === "DELETE" && pathname === "/lookup") {
      return json({ job: "l1", running: false, clips: [], total: 0, done: 0, added: 0 });
    }
    if (method === "POST" && pathname === "/queue") {
      writes.push(JSON.parse(options.body));
      return json({ clips: [], done: [] });
    }
    if (pathname === "/sizes" || pathname === "/links") return json({ idle: true, running: false });
    return json({ clips: [], done: [] });
  };

  return {
    asked,
    writes,
    restore: () => (globalThis.fetch = previous),
    /** Queues the next answer for a profile read; pass a promise to hold that poll open. */
    nextProfile: (answer) => profileAnswers.push(answer),
    nextLookup: (answer) => lookupAnswers.push(answer),
  };
}

const running = (job, newClips, extra = {}) => ({
  job,
  url: PROFILE,
  state: "running",
  running: true,
  count: newClips.length,
  clips: [],
  newClips,
  joined: false,
  ...extra,
});

const finishedScrape = (job, clips) => ({
  job,
  url: PROFILE,
  state: "done",
  running: false,
  count: clips.length,
  clips,
  newClips: [],
  username: "exampleuser",
  note: "",
  error: "",
});

const idleProfile = () => ({ idle: true, running: false });

const finishedLookup = (clips) => ({
  job: "l1",
  running: false,
  total: clips.length,
  done: clips.length,
  added: clips.length,
  clips: clips.map((clip) => ({ clip })),
  joined: false,
});

const idleLookup = () => ({ idle: true, running: false });

/** A flow over an empty page, with the grid's writes recorded rather than sent. */
function harness(server, links = "") {
  const store = createStore({ fetching: false, saving: false });
  const added = [];
  const grid = {
    addClips: (clips, at, job) => added.push({ links: clips.map((clip) => clip.link), at, job }),
    reportSizes: () => {},
    flushPending: async () => {},
  };
  const flow = createFetchFlow({
    store,
    grid,
    storage: memoryStorage(),
    linksBox: { value: links },
    ui: {
      setStatus: () => {},
      setProgress: () => {},
      setClipSize: () => {},
      setClipUrl: () => {},
      setLinksWaiting: () => {},
      render: () => {},
      resetPage: () => {},
      revealGrid: () => {},
    },
  });
  return { flow, added };
}

const emptyPage = () => {
  state.clips = [];
  state.done = [];
};

/**
 * One race, driven end to end: a tab follows a read, a clear lands, and the answer the tab had
 * already asked for comes back afterwards.
 *
 * `follow` starts the watch (`resumeScrape`, i.e. the tab that didn't start the read) and `clear` is
 * what the test does to it in between.
 */
async function race({ follow, hold, clear, then }) {
  emptyPage();
  const server = stubServer();
  const clock = fakeClock();
  try {
    const { flow, added } = harness(server);
    const watched = follow(flow);
    await tick();
    const held = hold(server);
    await tick();
    clear(flow);
    held.resolve();
    await clock.advance();
    await tick();
    return { flow, added, server, watched };
  } finally {
    clock.restore();
    server.restore();
    emptyPage();
  }
}

test("a snapshot already on its way back when the clear lands is not drawn", async () => {
  // The tab asked, the answer is in the air, the user clears the queue, and then the answer arrives.
  // It carries a page of clips and the page must not put them anywhere.
  const { added } = await race({
    follow: (flow) => flow.resumeScrape(),
    hold: (server) => {
      let resolve;
      const answer = new Promise((done) => (resolve = done));
      server.nextProfile(answer);
      return { resolve: () => resolve(running("p1", [record(CLIP_A)])) };
    },
    clear: (flow) => flow.onQueueCleared(),
  });

  assert.deepEqual(added, [], "a following tab doesn't draw a read whose queue has been emptied");
});

test("a snapshot that arrives after a clear, mid-read, is not drawn either", async () => {
  // The other side of the race: the first answer lands while everything is still fine, so the clips
  // are drawn as they should be; the clear comes next; the *next* poll's answer must then be refused.
  emptyPage();
  const server = stubServer();
  const clock = fakeClock();
  try {
    const { flow, added } = harness(server);
    server.nextProfile(running("p1", [record(CLIP_A)]));
    const watched = flow.resumeScrape();
    await tick();

    assert.deepEqual(added.map((write) => write.links), [[CLIP_A]], "before the clear, the clips are drawn");

    flow.onQueueCleared();
    // The clear empties the page's own copy of the grid, exactly as `doClearQueue` does.
    state.clips = [];

    server.nextProfile(running("p1", [record(CLIP_B)]));
    await clock.advance(); // the poller's next ask
    await clock.advance();
    await tick();

    assert.deepEqual(added.map((write) => write.links), [[CLIP_A]], "and nothing after the clear");
    assert.deepEqual(state.clips, [], "the cleared grid stayed empty");
    await watched;
  } finally {
    clock.restore();
    server.restore();
    emptyPage();
  }
});

test("a lookup's cards are not drawn after a clear", async () => {
  // A lookup's clips are drawn straight onto the page rather than written by it, so the guard there is
  // a draw guard only — but it's the same race and the same answer.
  const { added } = await race({
    follow: (flow) => flow.resumeLookup(),
    hold: (server) => {
      let resolve;
      const answer = new Promise((done) => (resolve = done));
      server.nextLookup(answer);
      return { resolve: () => resolve(finishedLookup([record(CLIP_A)])) };
    },
    clear: (flow) => flow.onQueueCleared(),
  });

  assert.equal(state.clips.length, 0, "a cleared grid isn't repainted from a lookup's answer");
  assert.deepEqual(added, []);
});

test("a clear leaves the page with nothing still asking", async () => {
  // The server cancels every job when the queue is cleared, so a tab that keeps polling is paying for
  // snapshots it has been told to throw away. A tab that *started* the read still confirms the stop it
  // asked for — one more poll, then silence — so what's pinned here is that the asking ends rather
  // than that it never happens again.
  emptyPage();
  const server = stubServer();
  const clock = fakeClock();
  try {
    const { flow } = harness(server);
    server.nextProfile(running("p1", [record(CLIP_A)]));
    const watched = flow.resumeScrape();
    await tick();

    flow.onQueueCleared();
    await clock.advance();
    await clock.advance();
    await clock.advance();
    await tick();
    await watched;

    const asked = server.asked.filter((ask) => ask.startsWith("GET /profile")).length;
    await clock.advance();
    await clock.advance();
    await tick();
    assert.equal(server.asked.filter((ask) => ask.startsWith("GET /profile")).length, asked, "the asking has stopped");
    assert.equal(clock.scheduled(), 0, "and no timer is left running behind the test");
  } finally {
    clock.restore();
    server.restore();
    emptyPage();
  }
});

test("a scrape's clips are tagged with the scrape, so the server can refuse a late write", async () => {
  // The write itself can be on the wire when the clear lands, and the server can't tell a late write
  // from a fresh one unless the write names the read it came from. That id is the whole mechanism on
  // the server's side (`isDiscardedJob`), so it's pinned here from the page's side.
  emptyPage();
  const server = stubServer();
  const clock = fakeClock();
  try {
    const { flow, added } = harness(server);
    server.nextProfile(running("p7", [record(CLIP_A)]));
    const watched = flow.resumeScrape();
    await tick();

    assert.equal(added[0].job, "p7", "the add carries the scrape's id");

    server.nextProfile(finishedScrape("p7", [record(CLIP_A)]));
    await clock.advance();
    await tick();
    await watched;
  } finally {
    clock.restore();
    server.restore();
    emptyPage();
  }
});

test("a fetch the user starts next is not held back by an earlier clear", async () => {
  // `queueDropped` refuses answers, so it must not outlive the read it was set for: a clear and then a
  // fresh Fetch is a queue the user asked for a second time. Driven through the real button handler,
  // because that reset only exists inside it.
  emptyPage();
  const server = stubServer();
  const clock = fakeClock();
  try {
    const { flow, added } = harness(server, PROFILE);
    server.nextProfile(running("p1", [record(CLIP_A)]));
    const watched = flow.resumeScrape();
    await tick();
    flow.onQueueCleared();
    await clock.advance();
    await clock.advance();
    await tick();
    await watched;
    assert.deepEqual(added.map((write) => write.links), [[CLIP_A]], "the clear refused everything after it");

    server.nextProfile(running("p2", [record(CLIP_B)]));
    const fetched = flow.onFetchClicked();
    await tick();
    server.nextProfile(finishedScrape("p2", [record(CLIP_B)]));
    await clock.advance();
    await tick();
    await fetched;

    assert.deepEqual(added.map((write) => write.links), [[CLIP_A], [CLIP_B]], "a fetch the user asked for is drawn");
  } finally {
    clock.restore();
    server.restore();
    emptyPage();
  }
});
