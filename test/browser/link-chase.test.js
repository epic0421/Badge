import { test } from "node:test";
import assert from "node:assert/strict";

import { state } from "../../public/js/app/state.js";
import { createFetchFlow } from "../../public/js/app/fetch-flow.js";
import { createStore } from "../../public/js/lib/store.js";

// What the page does with a clip Medal refused, and what the two page flags mean while a fetch runs.
//
// The server's fetch decides for itself whether a refused clip is worth another clip page (see
// `runWalk` in ../../../src/jobs/add-jobs.js, and the retry rule in ../../../shared/link-retry.js), so
// the page's job is only to draw the answer honestly and to carry the user's override. Drawing it
// honestly means keeping the *time* the refusal came back: a card with no time on it is a card the page
// would chase on every reload. The override means `force` has to reach the server, because the server
// is the one that reads the stored refusal before it spends a page — clearing the page's copy alone
// would leave the fetch skipping the clip anyway.

const DAY = 24 * 60 * 60_000;
const clip = (id, over = {}) => ({ link: `https://medal.tv/clips/${id}`, title: `clip ${id}`, ...over });
const refused = (id, ageMs = 60_000) =>
  clip(id, { linkFailed: true, linkFailedAt: new Date(Date.now() - ageMs).toISOString() });

const json = (value, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

/** A finished fetch that inserted `links` and answered nothing else. */
const finished = (events, over = {}) => ({
  job: "a1",
  state: "done",
  running: false,
  phase: "done",
  total: events.length,
  read: events.length,
  added: 0,
  failed: 0,
  seen: events.length,
  events,
  ...over,
});

/** A fetch that's still going. */
const running = (over = {}) => ({
  job: "a1",
  state: "running",
  running: true,
  phase: "reading",
  total: 1,
  read: 1,
  added: 1,
  failed: 0,
  seen: 0,
  events: [],
  ...over,
});

/**
 * Records every request and answers `/add` from a queue the test fills.
 *
 * Answers are taken in order, so a test can make the POST and the following polls say different
 * things — which is how a phase change is staged.
 */
function stubFetch(...answers) {
  const previous = globalThis.fetch;
  const asked = [];
  const queue = [...answers];
  globalThis.fetch = async (url, options = {}) => {
    const method = (options.method || "get").toUpperCase();
    asked.push({ method, url, body: options.body ? JSON.parse(options.body) : null });
    const next = queue.shift();
    return next === undefined ? json({ idle: true, running: false }) : typeof next === "function" ? next() : next;
  };
  return { asked, restore: () => (globalThis.fetch = previous) };
}

function buildFlow({ ui = {}, linksBox = { value: "" } } = {}) {
  const store = createStore({ fetching: false, saving: false, addRunning: false });
  const flow = createFetchFlow({
    store,
    linksBox,
    ui: {
      setStatus: () => {},
      setProgress: () => {},
      setClipSize: () => {},
      setClipUrl: () => {},
      render: () => {},
      resetPage: () => {},
      revealGrid: () => {},
      ...ui,
    },
  });
  return { flow, store };
}

function setup(clips) {
  state.clips = clips;
  return clips;
}

/** Lets the microtasks a resolved fetch answer sets off run to exhaustion. */
const tick = async () => {
  for (let i = 0; i < 12; i++) await new Promise((resolve) => setImmediate(resolve));
};

/**
 * A clock the test advances itself, so a poll can be moved on without waiting on the real interval.
 * Only `setTimeout`/`clearTimeout` are replaced, which is all the poller's default timer reads.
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
    async advance() {
      const batch = due;
      due = [];
      for (const timer of batch) timer.fn();
      await tick();
    },
    scheduled: () => due.length,
  };
}

const cleanup = (flow, pages, clock) => () => {
  flow.abortInFlight();
  flow.onQueueCleared();
  clock?.restore();
  pages.restore();
  state.clips = [];
  state.done = [];
};

test("a refusal the fetch reports back is stamped with the time it happened", async () => {
  // The page must not conclude a refusal is permanent without knowing when it was paid for — a card
  // with no time on it is a card the page chases on every reload.
  setup([]);
  const at = new Date(Date.now() - 3_600_000).toISOString();
  const stamped = [];
  const sized = [];
  const pages = stubFetch(
    json(
      finished([
        { link: "https://medal.tv/clips/aaa", clip: clip("aaa") },
        { link: "https://medal.tv/clips/aaa", url: "", at },
      ]),
    ),
  );
  const { flow, store } = buildFlow({
    linksBox: { value: "https://medal.tv/clips/aaa" },
    ui: {
      setClipUrl: (target, url, when) => stamped.push([target.link, url, when]),
      // Defaults to render.js's own, so the assertion is about intent: a refused clip's size is
      // *settled*, not left "still counting".
      setClipSize: (target, bytes, settled = true) => sized.push([target.link, bytes, settled]),
    },
  });

  try {
    flow.onFetchClicked();
    await tick();

    assert.deepEqual(
      stamped,
      [["https://medal.tv/clips/aaa", "", at]],
      "the answer's own time is passed through, not the page's clock",
    );
    // A clip Medal refused has no url to size, so its size is closed out too — otherwise the summary
    // keeps its "still counting" plus across every reload.
    assert.deepEqual(sized, [["https://medal.tv/clips/aaa", 0, true]], "and its size is settled at zero");
    assert.equal(state.clips.length, 1, "the clip the fetch inserted is the one that was answered about");
  } finally {
    cleanup(flow, pages)();
  }
});

test("a refusal nobody answered is not drawn as a refusal", async () => {
  // `url: null` means nobody replied — the server was unreachable, or the fetch was stopped mid-clip.
  // That says nothing about the clip, so the card stays savable and stays chaseable.
  setup([]);
  const stamped = [];
  const pages = stubFetch(
    json(
      finished([
        { link: "https://medal.tv/clips/aaa", clip: clip("aaa") },
        { link: "https://medal.tv/clips/aaa", url: null },
      ]),
    ),
  );
  const { flow, store } = buildFlow({
    linksBox: { value: "https://medal.tv/clips/aaa" },
    ui: { setClipUrl: (target, url) => stamped.push([target.link, url]) },
  });

  try {
    flow.onFetchClicked();
    await tick();
    assert.deepEqual(stamped, [], "an unanswered clip is left exactly as it was");
  } finally {
    cleanup(flow, pages)();
  }
});

test("cancel without a job handle looks up and stops the running fetch", async () => {
  const pages = stubFetch(json(running()), json({ job: "a1", cancelled: true }));
  const { flow } = buildFlow();

  try {
    await flow.stopFetch();
    assert.deepEqual(pages.asked.map((request) => request.method), ["GET", "DELETE"]);
    assert.equal(pages.asked[1].url, "/add?job=a1");
  } finally {
    pages.restore();
  }
});

test("\"ask again\" clears the mark and tells the server it was the user who asked", async () => {
  const target = refused("recent");
  setup([target, refused("other")]);
  const pages = stubFetch(json(finished([])));
  const { flow } = buildFlow();

  try {
    await flow.askAgainLink(target);

    assert.equal(target.linkFailed, false, "the card stops saying \"refused\" the moment it's asked again");
    assert.equal(target.linkFailedAt, "");

    const post = pages.asked.find((a) => a.method === "POST");
    assert.deepEqual(
      post.body.links,
      ["https://medal.tv/clips/recent"],
      "only the clip the user asked about is re-sent, not every refused card",
    );
    assert.equal(post.body.force, true, "the server clears its own marks before it reads them");
  } finally {
    cleanup(flow, pages)();
  }
});

test("\"ask again\" while a fetch runs joins it rather than starting a second", async () => {
  // A second fetch over the same grid would pay twice for the clips the first is already working on,
  // so the link goes onto the running one instead.
  setup([refused("recent")]);
  const clock = fakeClock();
  // The POST starts a fetch; the append's POST answers it, still running.
  const pages = stubFetch(json(running()), json(running({ seen: 0 })));
  const { flow } = buildFlow({ linksBox: { value: "https://medal.tv/u/exampleuser" } });

  try {
    flow.onFetchClicked();
    await tick();
    assert.equal(pages.asked.filter((a) => a.method === "POST").length, 1, "one fetch is running");

    await flow.askAgainLink(state.clips.length ? state.clips[0] : refused("recent"));

    const posts = pages.asked.filter((a) => a.method === "POST");
    assert.equal(posts.length, 2, "the re-ask is a second request, not a second fetch");
    assert.deepEqual(posts[1].body, { links: ["https://medal.tv/clips/recent"], force: true });
  } finally {
    cleanup(flow, pages, clock)();
  }
});

test("\"ask again\" on a clip that wasn't refused does nothing", async () => {
  // A card only ever offers the button when it's refused, so this is the guard against a caller that
  // works out the clip some other way — a stale reference, a card repainted after the answer landed.
  setup([clip("aaa", { url: "https://cdn.medal.tv/a.mp4" })]);
  const pages = stubFetch();
  const { flow } = buildFlow();

  try {
    await flow.askAgainLink(state.clips[0]);
    assert.deepEqual(pages.asked, [], "nothing to re-ask, so nothing to ask");
  } finally {
    cleanup(flow, pages)();
  }
});

test("a fetch that stopped at its limit is reported as stopped, not as finished", async () => {
  // A fetch that gave up at its cap still has clips outstanding. Reporting only the failures reads as
  // "these are the bad ones" when the truth is "there are more, and it stopped".
  setup([]);
  let status = "";
  const pages = stubFetch(json(finished([], { added: 2_000, total: 3_000, stopped: "count" })));
  const { flow, store } = buildFlow({
    linksBox: { value: "https://medal.tv/u/exampleuser" },
    ui: { setStatus: (text) => (status = text) },
  });

  try {
    flow.onFetchClicked();
    await tick();
    assert.match(status, /2,000-link limit/, "the sentence names the limit the fetch hit");
  } finally {
    cleanup(flow, pages)();
  }
});

test("a page that reopens onto a running fetch says what it's waiting on", async () => {
  // The bar only appears once the first answer lands. A page that has just reopened has no idea the
  // server is still working, and without this it looks like a grid that stopped filling in.
  //
  // There's one sentence whichever tab started the fetch: a fetch is shared, so "did I start this?"
  // is no longer a question the page can answer or needs to.
  setup([]);
  const lines = [];
  const captions = [];
  const pages = stubFetch(json(running({ phase: "resolving", urlsTotal: 10, urlsPending: 4 })));
  const { flow } = buildFlow({
    ui: {
      setStatus: (text) => lines.push(text),
      setProgress: (fraction, caption) => captions.push([fraction, caption]),
    },
  });

  try {
    const watching = flow.resumeAdd();
    await tick();

    assert.deepEqual(lines, ["Looking up clip links…"], "the line names the phase the server is in");
    assert.match(captions.at(-1)?.[1] ?? "", /6 of 10/, "and the bar says how far through it it is");
    assert.match(captions.at(-1)?.[1] ?? "", /safe to close this tab/, "and that closing the page costs nothing");

    flow.abortInFlight();
    await watching;
  } finally {
    cleanup(flow, pages)();
  }
});

test("a page that reopens onto nothing running says nothing", async () => {
  // The ordinary case on load, and not worth a word over the top of a grid that has just been drawn.
  setup([]);
  let calls = 0;
  const pages = stubFetch(json({ idle: true, running: false }));
  const { flow } = buildFlow({ ui: { setStatus: () => (calls += 1) } });

  try {
    await flow.resumeAdd();
    assert.equal(calls, 0);
  } finally {
    cleanup(flow, pages)();
  }
});

test("a running fetch locks the add side, and hands it back when only sizes are left", async () => {
  setup([]);
  const clock = fakeClock();
  // The POST answers "reading"; the next poll answers "sizing" — the tail where the cards are all on
  // the grid and only file sizes are still coming in.
  const pages = stubFetch(json(running({ phase: "reading" })), json(running({ phase: "sizing", added: 40 })));
  const { flow, store } = buildFlow({ linksBox: { value: "https://medal.tv/u/exampleuser" } });

  try {
    flow.onFetchClicked();
    // Both flags are true the instant the fetch is *asked* for, because a page that unlocked itself in
    // the gap between the click and the answer let "Clear queue" through over a fetch already asked for.
    assert.equal(store.get("fetching"), true, "a fetch the user asked for locks the add side at once");
    assert.equal(store.get("addRunning"), true, "and the bar has a Cancel to press");

    await tick();
    assert.equal(store.get("fetching"), true, "confirmed reading, so still locked");

    await clock.advance();
    assert.equal(store.get("fetching"), false, "a sizing tail doesn't hold the grid, so it doesn't lock it");
    assert.equal(store.get("addRunning"), true, "but the fetch is still going, so the Cancel stays live");

    flow.stopFetch();
    assert.match(pages.asked.some((a) => a.method === "DELETE") ? "deleted" : "", /deleted/, "Cancel reaches the server");
  } finally {
    cleanup(flow, pages, clock)();
  }
});

test("reopening onto nothing running never locks the page", async () => {
  setup([]);
  const pages = stubFetch(json({ idle: true, running: false }));
  const { flow, store } = buildFlow();

  try {
    await flow.resumeAdd();
    assert.equal(store.get("fetching"), false, "a page that reopens onto an idle server is not fetching");
    assert.equal(store.get("addRunning"), false, "and it has nothing to cancel");
  } finally {
    cleanup(flow, pages)();
  }
});
