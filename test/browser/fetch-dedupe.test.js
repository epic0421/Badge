import { test } from "node:test";
import assert from "node:assert/strict";

import { createFetchFlow } from "../../public/js/app/fetch-flow.js";
import { state } from "../../public/js/app/state.js";
import { createStore } from "../../public/js/lib/store.js";

// A clip that saved earlier this session sits on the done list, not the queue, and asking for it again
// is a request rather than a mistake: the page queues a fresh card and leaves the record's row exactly
// where it was, so the clip can be on the list and in the record at once. Every "is this already
// here?" test therefore looks at the queue only — and the ones here also pin that the record keeps its
// row, which is the whole point of letting a saved clip be asked for again.
//
// Since Stage 3 the *server* is the one that decides what's new: the page sends the links, and the
// fetch echoes back the cards it actually inserted. So these drive the real `onFetchClicked` against a
// stubbed `/add` and check what the page draws from the job's answers — including the answer "nothing
// was new", which arrives as no cards at all.

const CLIP = "https://medal.tv/games/medal/clips/aBcDeFgHiJkLmNoPq";
const PROFILE = "https://medal.tv/u/someone";

/** The card a fetch echoes back for a clip it put on the grid. */
const card = (link = CLIP, extra = {}) => ({
  link,
  url: "https://cdn.medal.tv/video.mp4",
  title: "A clip",
  username: "someone",
  game: "Medal",
  date: "2026-01-01T00:00:00.000Z",
  thumbnail: "",
  ...extra,
});

const clipEvent = (c) => ({ link: c.link, clip: c });

const json = (value) =>
  new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });

/**
 * A server that answers `POST /add` with one finished snapshot, and records what it was asked for.
 *
 * `running: false` settles the watch on the first answer, so the flow never starts a poll and the test
 * can't leave a timer behind.
 */
function stubServer({ cards = [], nothingNew = false } = {}) {
  const previous = globalThis.fetch;
  const asked = [];
  globalThis.fetch = async (url, options = {}) => {
    const method = (options.method || "GET").toUpperCase();
    asked.push({ line: `${method} ${url}`, body: options.body ? JSON.parse(options.body) : null });
    if (nothingNew) return json({ idle: true, nothingNew: true, running: false });
    return json({
      job: "a1",
      state: "done",
      running: false,
      phase: "done",
      total: cards.length,
      read: cards.length,
      added: cards.length,
      failed: 0,
      seen: cards.length,
      events: cards.map(clipEvent),
    });
  };
  return { asked, restore: () => (globalThis.fetch = previous) };
}

/** Builds a flow over an empty page, with the box's contents supplied by the test. */
function harness(text, server) {
  const store = createStore({ fetching: false, saving: false, addRunning: false });
  const status = [];
  const flow = createFetchFlow({
    store,
    linksBox: { value: text },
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

/**
 * Waits for the fetch the click started to finish reporting.
 *
 * `onFetchClicked` deliberately doesn't hand back a promise — a Fetch press isn't something the button
 * waits on — so a test has to watch for the end instead. Both flags going idle happens in the same
 * `publishFlags` call that precedes the closing sentence, so once they're back the line is written.
 */
async function settled(store) {
  for (let i = 0; i < 200 && (store.get("fetching") || store.get("addRunning")); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  // The sentence is set from the continuation after the flags go idle.
  await new Promise((resolve) => setTimeout(resolve, 0));
}

test("a profile re-fetch queues a saved clip and leaves its record row alone", async () => {
  emptyPage();
  // The clip is on the done list, exactly as a save leaves it.
  state.done = [{ link: CLIP, title: "A clip", url: "", savedAs: "a-clip.mp4", savedAt: "2026-01-02T00:00:00.000Z" }];

  const server = stubServer({ cards: [card()] });
  try {
    const { flow, status, store } = harness(PROFILE, server);
    flow.onFetchClicked();
    await settled(store);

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

  const server = stubServer({ cards: [card(), card(other)] });
  try {
    const { flow, status, store } = harness(PROFILE, server);
    flow.onFetchClicked();
    await settled(store);

    assert.deepEqual(state.clips.map((clip) => clip.link).sort(), [CLIP, other].sort(), "both clips land");
    assert.equal(state.done.length, 1, "and the re-asked clip's record row stayed put");
    assert.match(status.at(-1) ?? "", /Added 2 clips/, "and the count says two");
  } finally {
    server.restore();
    emptyPage();
  }
});

test("a pasted link that's already saved is still sent to the server", async () => {
  emptyPage();
  state.done = [{ link: CLIP, title: "A clip", url: "", savedAs: "a-clip.mp4" }];

  const server = stubServer({ cards: [card()] });
  try {
    const { flow, store } = harness(CLIP, server);
    flow.onFetchClicked();
    await settled(store);

    const post = server.asked.find((entry) => entry.line === "POST /add");
    assert.ok(post, "the page asks, even for a clip it knows is saved");
    assert.deepEqual(post.body.links, [CLIP], "and it sends the link the user pasted, unchanged");
    assert.deepEqual(state.clips.map((clip) => clip.link), [CLIP]);
    assert.equal(state.done.length, 1, "and the record's row stayed");
  } finally {
    server.restore();
    emptyPage();
  }
});

test("a card for a saved clip is drawn on the queue beside its record row", async () => {
  emptyPage();
  state.done = [{ link: CLIP, title: "A clip", url: "", savedAs: "a-clip.mp4" }];

  // The box holds a link the page didn't know was saved — a second tab saved it — so the fetch runs
  // and echoes both cards back.
  const second = "https://medal.tv/games/medal/clips/qQwWeErTyUiIoPpAs";
  const server = stubServer({ cards: [card(), card(second)] });
  try {
    const { flow, store } = harness(second, server);
    flow.onFetchClicked();
    await settled(store);

    assert.deepEqual(state.clips.map((clip) => clip.link).sort(), [CLIP, second].sort(), "both clips land");
    assert.equal(state.done.length, 1, "and the record keeps its row beside the new tile");
  } finally {
    server.restore();
    emptyPage();
  }
});

test("a clip already on the queue is skipped, and the page says so", async () => {
  emptyPage();
  state.clips = [{ link: CLIP, title: "A clip", url: "https://cdn.medal.tv/old.mp4" }];

  // The server holds the clip already and has nothing to insert, so it answers with no cards at all.
  const server = stubServer({ nothingNew: true });
  try {
    const { flow, status, store } = harness(`${PROFILE}\n${CLIP}`, server);
    flow.onFetchClicked();
    await settled(store);

    assert.equal(state.clips.length, 1, "one clip in, one clip out");
    assert.match(status.at(-1) ?? "", /Nothing new to add/);
  } finally {
    server.restore();
    emptyPage();
  }
});
