import { test } from "node:test";
import assert from "node:assert/strict";

import { createFetchFlow } from "../../public/js/app/fetch-flow.js";
import { state } from "../../public/js/app/state.js";
import { createStore } from "../../public/js/lib/store.js";

// "Clear queue" empties the server's grid and cancels the fetch that's writing to it. What's left for
// the page is the race: a snapshot it asked for a moment ago can still be on its way back, and it
// carries the clips the user just deleted. The tab that pressed the button is usually not the tab that
// started the fetch, so the refusal can't depend on who owns what — it's the page deciding it has
// stopped drawing this grid.
//
// Since Stage 3 the page never writes clips at all, so the guard is a draw guard only. It's still a
// flag rather than the absence of a handle: the flow only decides what to do with a fetch once `ready`
// has answered, which is a step *after* an answer that already landed.
//
// These drive the real flow over a stubbed server with a clock the test turns by hand, because every
// interesting case here is a race between a clear and a poll, and a test that waits on the real
// 1.5-second poll interval is a test nobody runs.

const PROFILE = "https://medal.tv/u/example";
const CLIP_A = "https://medal.tv/games/medal/clips/aAAAAAAAAAAAAAAAA";
const CLIP_B = "https://medal.tv/games/medal/clips/bBBBBBBBBBBBBBBBB";

const card = (link) => ({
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

const idleAdd = () => ({ idle: true, running: false });

/** A running fetch that has placed `links` and is still going. */
const running = (links, extra = {}) => ({
  job: "a1",
  state: "running",
  running: true,
  phase: "reading",
  total: links.length,
  read: links.length,
  added: links.length,
  failed: 0,
  seen: links.length,
  events: links.map((link) => ({ link, clip: card(link) })),
  ...extra,
});

/**
 * A server that answers `/add` from a queue the test fills, and records every request.
 *
 * An answer may be a promise, which is how a request is left hanging mid-air: it has gone out, and the
 * test decides when — and whether — it comes back. That's the whole shape of the bug.
 */
function stubServer() {
  const previous = globalThis.fetch;
  const asked = [];
  const answers = [];

  globalThis.fetch = async (url, options = {}) => {
    const method = (options.method || "GET").toUpperCase();
    const pathname = url.split("?")[0];
    asked.push(`${method} ${url}`);

    if (pathname !== "/add") return json(idleAdd());
    if (method === "DELETE") return json({ job: "a1", state: "cancelled", running: false, events: [], seen: 0 });
    return json(await (answers.shift() ?? idleAdd()));
  };

  return {
    asked,
    restore: () => (globalThis.fetch = previous),
    /** Queues the next answer for any `/add` request; pass a promise to hold that request open. */
    next: (answer) => answers.push(answer),
  };
}

/** A flow over an empty page. */
function harness(server, links = "") {
  const store = createStore({ fetching: false, saving: false, addRunning: false });
  const status = [];
  const flow = createFetchFlow({
    store,
    linksBox: { value: links },
    ui: {
      setStatus: (message) => status.push(message),
      setProgress: () => {},
      setClipSize: () => {},
      setClipUrl: () => {},
      render: () => {},
      resetPage: () => {},
      revealGrid: () => {},
    },
  });
  return { flow, status, store };
}

const emptyPage = () => {
  state.clips = [];
  state.done = [];
};

const linksOnPage = () => state.clips.map((clip) => clip.link);

/**
 * One race, driven end to end: a tab follows a fetch, a clear lands, and the answer the tab had
 * already asked for comes back afterwards.
 */
async function race({ follow, hold, clear }) {
  emptyPage();
  const server = stubServer();
  const clock = fakeClock();
  try {
    const { flow } = harness(server, PROFILE);
    const watched = follow(flow);
    await tick();
    const held = hold(server);
    await tick();
    clear(flow);
    held.resolve();
    await clock.advance();
    await tick();
    return { flow, server, watched };
  } finally {
    clock.restore();
    server.restore();
    emptyPage();
  }
}

/** Holds the next `/add` request open until the test resolves it. */
function holdAnswer() {
  let resolve;
  const answer = new Promise((done) => (resolve = done));
  return { answer, resolve: (value) => resolve(value) };
}

test("a snapshot already on its way back when the clear lands is not drawn", async () => {
  // The tab asked, the answer is in the air, the user clears the queue, and then the answer arrives.
  // It carries a page of clips and the page must not put them anywhere.
  const held = holdAnswer();
  await race({
    follow: (flow) => flow.onFetchClicked(),
    hold: (server) => {
      server.next(held.answer);
      return { resolve: () => held.resolve(running([CLIP_A])) };
    },
    clear: (flow) => flow.onQueueCleared(),
  });

  assert.deepEqual(linksOnPage(), [], "a following tab doesn't draw a fetch whose queue has been emptied");
});

test("a snapshot that arrives after a clear, mid-fetch, is not drawn either", async () => {
  // The other side of the race: the first answer lands while everything is still fine, so the clips
  // are drawn as they should be; the clear comes next; the *next* poll's answer must then be refused.
  emptyPage();
  const server = stubServer();
  const clock = fakeClock();
  try {
    const { flow } = harness(server, PROFILE);
    server.next(running([CLIP_A]));
    flow.onFetchClicked();
    await tick();

    assert.deepEqual(linksOnPage(), [CLIP_A], "before the clear, the clips are drawn");

    flow.onQueueCleared();
    // The clear empties the page's own copy of the grid, exactly as `doClearQueue` does.
    state.clips = [];

    server.next(running([CLIP_A, CLIP_B]));
    await clock.advance(); // the poller's next ask
    await clock.advance();
    await tick();

    assert.deepEqual(linksOnPage(), [], "nothing after the clear is drawn");
  } finally {
    clock.restore();
    server.restore();
    emptyPage();
  }
});

test("a clear leaves the page with nothing still asking", async () => {
  // The server cancels the fetch when the queue is cleared, so a tab that keeps polling is paying for
  // snapshots it has been told to throw away. What's pinned here is that the asking ends rather than
  // that it never happens again — a poll already in flight still has to come back.
  emptyPage();
  const server = stubServer();
  const clock = fakeClock();
  try {
    const { flow } = harness(server, PROFILE);
    server.next(running([CLIP_A]));
    flow.onFetchClicked();
    await tick();
    // One poll first, so "the asking has stopped" is a change rather than a test that never asked.
    await clock.advance();

    flow.onQueueCleared();
    await clock.advance();
    await clock.advance();
    await tick();

    const asked = server.asked.filter((ask) => ask.startsWith("GET /add")).length;
    await clock.advance();
    await clock.advance();
    await clock.advance();
    await tick();
    assert.equal(server.asked.filter((ask) => ask.startsWith("GET /add")).length, asked, "the asking has stopped");
    assert.equal(clock.scheduled(), 0, "and no timer is left running behind the test");
  } finally {
    clock.restore();
    server.restore();
    emptyPage();
  }
});

test("a clear doesn't cancel the fetch, because the server already did", async () => {
  // Cancelling is the server's, not the page's: it stops the fetch the moment its grid is emptied,
  // which is the only point that knows the grid is gone for every tab at once. A page that also
  // cancelled would be a page that stopped a fetch another tab was still waiting on.
  emptyPage();
  const server = stubServer();
  const clock = fakeClock();
  try {
    const { flow } = harness(server, PROFILE);
    server.next(running([CLIP_A]));
    flow.onFetchClicked();
    await tick();

    flow.onQueueCleared();
    await clock.advance();
    await tick();

    assert.deepEqual(
      server.asked.filter((ask) => ask.startsWith("DELETE")),
      [],
      "the page lets go of the fetch without stopping it",
    );
  } finally {
    clock.restore();
    server.restore();
    emptyPage();
  }
});

test("a fetch requested during a clear is not started", async () => {
  const server = stubServer();
  const status = [];
  const flow = createFetchFlow({
    store: createStore({ fetching: false, saving: false, addRunning: false }),
    linksBox: { value: PROFILE },
    allowFetch: () => false,
    ui: { setStatus: (message) => status.push(message) },
  });
  try {
    flow.onFetchClicked();
    assert.deepEqual(server.asked, [], "the clear owns the server until it finishes");
    assert.match(status[0], /Wait for the queue clear/);
  } finally {
    flow.onQueueCleared();
    server.restore();
    emptyPage();
  }
});

test("a fetch the user starts next is not held back by an earlier clear", async () => {
  // The refusal to draw is what an *earlier* queue deserves, so it must not outlive it: a clear and
  // then a fresh Fetch is a queue the user asked for a second time. Driven through the real button
  // handler, because that reset only exists inside it.
  emptyPage();
  const server = stubServer();
  const clock = fakeClock();
  try {
    const { flow } = harness(server, PROFILE);
    server.next(running([CLIP_A]));
    flow.onFetchClicked();
    await tick();
    flow.onQueueCleared();
    state.clips = [];
    await clock.advance();
    await clock.advance();
    await tick();
    assert.deepEqual(linksOnPage(), [], "the clear refused everything after it");

    server.next(running([CLIP_B]));
    flow.onFetchClicked();
    await tick();
    await clock.advance();
    await tick();

    assert.deepEqual(linksOnPage(), [CLIP_B], "a fetch the user asked for is drawn");
  } finally {
    clock.restore();
    server.restore();
    emptyPage();
  }
});

test("a clear during the page's first probe still hands the add-side controls back", async () => {
  // A page that loads while a fetch is running is locked from its first frame, and it stays locked on
  // the server's word alone — read out of the markup — until *this page's own* probe comes back. That
  // answer is what retires the claim, and it is only ever sent from one place: the branch of `follow`
  // that runs when nothing has superseded it.
  //
  // So a clear landing inside the probe's window is not harmless. It bumps the generation, the branch
  // is skipped, the claim is never retired, and the page is left with a disabled links box and a hidden
  // Download button while nothing at all is running. Only a reload gets it back.
  emptyPage();
  const server = stubServer();
  const clock = fakeClock();
  try {
    const store = createStore({ fetching: false, saving: false, addRunning: false });
    let addAnswers = 0;
    const flow = createFetchFlow({
      store,
      linksBox: { value: PROFILE },
      ui: {
        setStatus: () => {},
        setProgress: () => {},
        setClipSize: () => {},
        setClipUrl: () => {},
        render: () => {},
        resetPage: () => {},
        revealGrid: () => {},
        onAddAnswer: () => {
          addAnswers += 1;
        },
      },
    });

    const held = holdAnswer();
    server.next(held.answer);
    const watched = flow.resumeAdd(); // what main.js does last at boot
    await tick();

    flow.onQueueCleared(); // this tab's "Clear queue", or a sibling tab's
    held.resolve(running([CLIP_A]));
    await clock.advance();
    await tick();
    await watched;

    assert.equal(
      addAnswers,
      1,
      "the probe still has to retire the boot claim, or the page stays locked with nothing running",
    );
  } finally {
    clock.restore();
    server.restore();
    emptyPage();
  }
});
