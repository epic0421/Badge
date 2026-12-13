import { test } from "node:test";
import assert from "node:assert/strict";

import { createFetchFlow } from "../../public/js/app/fetch-flow.js";
import { state } from "../../public/js/app/state.js";
import { createStore } from "../../public/js/lib/store.js";

// A clip that saved earlier this session sits on the done list, not the queue, and asking for it again
// is a request rather than a mistake: the page queues a fresh card and leaves the record's row exactly
// where it was, so the clip can be on the list and in the record at once. Every page-side "is this
// already here?" test therefore looks at the queue only — and the ones here also pin that the record
// keeps its row, which is the whole point of letting a saved clip be asked for again.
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

test("a profile re-fetch queues a saved clip and leaves its record row alone", async () => {
  emptyPage();
  // The clip is on the done list, exactly as a save leaves it.
  state.done = [{ link: CLIP, title: "A clip", url: "", savedAs: "a-clip.mp4", savedAt: "2026-01-02T00:00:00.000Z" }];

  const server = stubServer({ profileClips: [record()], lookupCards: [] });
  try {
    const { flow, status } = harness(PROFILE, server);
    await flow.onFetchClicked();

    assert.deepEqual(state.clips.map((clip) => clip.link), [CLIP], "a saved clip is the user's to ask for again");
    assert.equal(state.done.length, 1, "and the record's row stays — the clip is in both lists at once");
    assert.match(status.at(-1) ?? "", /Added 1 clip/, "and the page says so rather than calling it a duplicate");
  } finally {
    server.restore();
    emptyPage();
  }
});

test("a profile re-fetch queues a saved clip alongside a new one", async () => {
  emptyPage();
  const other = "https://medal.tv/games/medal/clips/zZyYxXwWvVuUtTsSr";
  state.done = [{ link: CLIP, title: "A clip", url: "", savedAs: "a-clip.mp4" }];

  const server = stubServer({ profileClips: [record(), record(other)], lookupCards: [] });
  try {
    const { flow, status } = harness(PROFILE, server);
    await flow.onFetchClicked();

    assert.deepEqual(state.clips.map((clip) => clip.link).sort(), [CLIP, other].sort(), "both clips land");
    assert.equal(state.done.length, 1, "and the re-asked clip's record row stayed put");
    assert.match(status.at(-1) ?? "", /Added 2 clips/, "and the count says two");
  } finally {
    server.restore();
    emptyPage();
  }
});

test("a pasted link that's already saved is still fetched", async () => {
  emptyPage();
  state.done = [{ link: CLIP, title: "A clip", url: "", savedAs: "a-clip.mp4" }];

  const server = stubServer({ profileClips: [], lookupCards: [record()] });
  try {
    const { flow } = harness(CLIP, server);
    await flow.onFetchClicked();

    assert.equal(
      server.asked.some((line) => line.startsWith("POST /lookup")),
      true,
      "a saved clip is a clip the user asked for, so it's worth a lookup",
    );
    assert.deepEqual(state.clips.map((clip) => clip.link), [CLIP]);
    assert.equal(state.done.length, 1, "and the record's row stayed");
  } finally {
    server.restore();
    emptyPage();
  }
});

test("a lookup's card for a saved clip is drawn on the queue beside its record row", async () => {
  emptyPage();
  state.done = [{ link: CLIP, title: "A clip", url: "", savedAs: "a-clip.mp4" }];

  // The box holds a link the page didn't know was saved — a second tab saved it — so the lookup runs
  // and echoes the card back. `adoptLookupCards` is the half that queues it without disturbing the row.
  const second = "https://medal.tv/games/medal/clips/qQwWeErTyUiIoPpAs";
  const server = stubServer({ profileClips: [], lookupCards: [record(), record(second)] });
  try {
    const { flow } = harness(second, server);
    await flow.onFetchClicked();

    assert.deepEqual(state.clips.map((clip) => clip.link).sort(), [CLIP, second].sort(), "both clips land");
    assert.equal(state.done.length, 1, "and the record keeps its row beside the new tile");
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
