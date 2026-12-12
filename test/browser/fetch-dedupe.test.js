import { test } from "node:test";
import assert from "node:assert/strict";

import { createFetchFlow } from "../../public/js/app/fetch-flow.js";
import { state } from "../../public/js/app/state.js";
import { createStore } from "../../public/js/lib/store.js";

// A clip that saved earlier this session sits on the done list, not the queue, and the server refuses
// it as a duplicate. Every page-side "is this already here?" test therefore has to look at both lists:
// a page that only looked at the queue drew a tile the server had refused to add, so the two disagreed
// until the next reload — and the status line claimed the clip had been added.
//
// These drive the real `onFetchClicked` with a stubbed server, so the guard is the code path the button
// runs rather than a copy of its filter.

const CLIP = "https://medal.tv/games/medal/clips/aBcDeFgHiJkLmNoPq";
const PROFILE = "https://medal.tv/u/someone";

/** The clip record a profile scrape or a lookup answers with. */
const record = (link = CLIP, extra = {}) => ({
  link,
  url: "https://cdn.medal.tv/video.mp4",
  title: "A clip",
  username: "someone",
  game: "Medal",
  date: "2026-01-01T00:00:00.000Z",
  thumbnail: "",
  ...extra,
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
 * A server that answers every job with one finished snapshot, and records what it was asked for.
 *
 * `/profile` and `/lookup` both get `running: false` answers, so the flow never starts a poll and the
 * test can't leave a timer behind.
 */
function stubServer({ profileClips, lookupCards }) {
  const previous = globalThis.fetch;
  const asked = [];
  globalThis.fetch = async (url, options = {}) => {
    const method = (options.method || "GET").toUpperCase();
    asked.push(`${method} ${url}`);
    if (url.startsWith("/profile")) {
      return json({
        job: "p1",
        url: PROFILE,
        state: "done",
        running: false,
        count: profileClips.length,
        clips: profileClips,
        newClips: [],
        joined: false,
      });
    }
    if (url.startsWith("/lookup")) {
      return json({
        job: "l1",
        running: false,
        total: lookupCards.length,
        done: lookupCards.length,
        added: lookupCards.length,
        clips: lookupCards.map((clip) => ({ clip })),
        joined: false,
      });
    }
    // Sizes and link walks: nothing owed, so both go straight back to idle.
    if (url.startsWith("/sizes")) return json({ idle: true, running: false });
    if (url.startsWith("/links")) return json({ idle: true, running: false });
    return json({ ok: true, clips: [], done: [] });
  };
  return { asked, restore: () => (globalThis.fetch = previous) };
}

/** Builds a flow over an empty page, with the box's contents supplied by the test. */
function harness(text, server, seen = []) {
  const store = createStore({ fetching: false, saving: false });
  const grid = { addClips: (clips) => seen.push(...clips), flushPending: async () => {} };
  const status = [];
  const flow = createFetchFlow({
    store,
    grid,
    storage: memoryStorage(),
    linksBox: { value: text },
    ui: {
      setStatus: (message) => status.push(message),
      setProgress: () => {},
      setClipSize: () => {},
      setClipUrl: () => {},
      setLinksWaiting: () => {},
      render: () => {},
      resetPage: () => {},
    },
  });
  return { flow, status };
}

const emptyPage = () => {
  state.clips = [];
  state.done = [];
};

test("a profile re-fetch doesn't put a saved clip back on the queue", async () => {
  emptyPage();
  // The clip is on the done list, exactly as a save leaves it.
  state.done = [{ link: CLIP, title: "A clip", url: "", savedAs: "a-clip.mp4", savedAt: "2026-01-02T00:00:00.000Z" }];

  const server = stubServer({ profileClips: [record()], lookupCards: [] });
  try {
    const { flow, status } = harness(PROFILE, server);
    await flow.onFetchClicked();

    assert.deepEqual(state.clips.map((clip) => clip.link), [], "the done clip must not reappear on the queue");
    assert.equal(state.done.length, 1, "and it must still be on the done list");
    assert.match(status.at(-1) ?? "", /Nothing new to add/, "and the page must not claim it added one");
  } finally {
    server.restore();
    emptyPage();
  }
});

test("a profile re-fetch queues only the clips that aren't already saved", async () => {
  emptyPage();
  const other = "https://medal.tv/games/medal/clips/zZyYxXwWvVuUtTsSr";
  state.done = [{ link: CLIP, title: "A clip", url: "", savedAs: "a-clip.mp4" }];

  const server = stubServer({ profileClips: [record(), record(other)], lookupCards: [] });
  try {
    const { flow, status } = harness(PROFILE, server);
    await flow.onFetchClicked();

    assert.deepEqual(state.clips.map((clip) => clip.link), [other], "only the clip the server would accept");
    assert.match(status.at(-1) ?? "", /Added 1 clip/, "and the count says one, not two");
  } finally {
    server.restore();
    emptyPage();
  }
});

test("a pasted link that's already saved isn't sent to the lookup", async () => {
  emptyPage();
  state.done = [{ link: CLIP, title: "A clip", url: "", savedAs: "a-clip.mp4" }];

  const server = stubServer({ profileClips: [], lookupCards: [] });
  try {
    const { flow, status } = harness(CLIP, server);
    await flow.onFetchClicked();

    assert.equal(
      server.asked.some((line) => line.startsWith("POST /lookup")),
      false,
      "a clip the server would refuse must not cost a lookup",
    );
    assert.match(status.at(-1) ?? "", /Nothing new to fetch/);
    assert.deepEqual(state.clips, []);
  } finally {
    server.restore();
    emptyPage();
  }
});

test("a lookup's card for a saved clip isn't drawn on the queue", async () => {
  emptyPage();
  state.done = [{ link: CLIP, title: "A clip", url: "", savedAs: "a-clip.mp4" }];

  // The box holds a link the page didn't know was saved — a second tab saved it — so the lookup runs
  // and echoes the card back. `adoptLookupCards` is the half that has to refuse it.
  const second = "https://medal.tv/games/medal/clips/qQwWeErTyUiIoPpAs";
  const server = stubServer({ profileClips: [], lookupCards: [record(), record(second)] });
  try {
    const { flow } = harness(second, server);
    await flow.onFetchClicked();

    assert.deepEqual(state.clips.map((clip) => clip.link), [second], "the new clip lands, the saved one doesn't");
  } finally {
    server.restore();
    emptyPage();
  }
});

test("a clip already on the queue is still skipped by both paths", async () => {
  emptyPage();
  state.clips = [{ link: CLIP, title: "A clip", url: "https://cdn.medal.tv/old.mp4" }];

  const server = stubServer({ profileClips: [record()], lookupCards: [record()] });
  try {
    const { flow, status } = harness(`${PROFILE}\n${CLIP}`, server);
    await flow.onFetchClicked();

    assert.equal(state.clips.length, 1, "one clip in, one clip out");
    assert.match(status.at(-1) ?? "", /Nothing new to add/);
  } finally {
    server.restore();
    emptyPage();
  }
});
