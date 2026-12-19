import { test } from "node:test";
import assert from "node:assert/strict";

import { createFetchFlow } from "../../public/js/app/fetch-flow.js";
import { state } from "../../public/js/app/state.js";
import { createStore } from "../../public/js/lib/store.js";

// A boot resume is a *question* to the server: "is a fetch still running?" On an ordinary reload the
// answer is "no", and the page must never look busy while the question is in the air.
//
// It used to. Each of the four old resumes installed its handle and published the flags before the
// server had answered, so `fetching` went true on the strength of an unanswered probe. The renderer
// reads that flag as "a read is running, so the Download button comes out of the bar", so every reload
// hid the button for a frame and put it back — which resized the bar's controls column and shifted
// everything beside it. These pin the rule: a handle says this page asked; only the server's answer
// says there is something to wait for.

const json = (value, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

/**
 * A server that answers "nothing is running", and which records the flags as they were published
 * *while* the request was in flight.
 *
 * The recording is the test: a flag that only ever settles back to false after the answer arrives is
 * harmless, and it's the value during the request that the page painted.
 */
function idleServer(store, { delayMs = 0 } = {}) {
  const previous = globalThis.fetch;
  const published = [];
  const unsubscribe = store.subscribe((snapshot) => published.push({ ...snapshot }));
  globalThis.fetch = async (url) => {
    const during = { fetching: store.get("fetching"), addRunning: store.get("addRunning"), url };
    if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
    published.push(during);
    return json({ idle: true, running: false });
  };
  return { published, restore: () => (globalThis.fetch = previous, unsubscribe()) };
}

function harness(store) {
  return createFetchFlow({
    store,
    linksBox: { value: "" },
    ui: {
      setStatus: () => {},
      setProgress: () => {},
      setClipSize: () => {},
      setClipUrl: () => {},
      render: () => {},
      resetPage: () => {},
    },
  });
}

const emptyPage = () => {
  state.clips = [];
  state.done = [];
};

test("a boot resume leaves the page idle while the server is still answering", async () => {
  emptyPage();
  const store = createStore({ fetching: false, saving: false, addRunning: false });
  const server = idleServer(store, { delayMs: 5 });
  try {
    const flow = harness(store);
    await flow.resumeAdd();

    assert.equal(store.get("fetching"), false, "no running fetch means the page is not fetching");
    assert.equal(store.get("addRunning"), false, "and there is nothing for the bar to cancel");
    assert.deepEqual(
      server.published.filter((s) => s.fetching || s.addRunning),
      [],
      "and no request was ever in flight over flags claiming something was",
    );
  } finally {
    server.restore();
    emptyPage();
  }
});

test("a resume that finds a real job does lock the page once the server confirms it", async () => {
  emptyPage();
  const store = createStore({ fetching: false, saving: false, addRunning: false });
  const previous = globalThis.fetch;
  const asked = [];
  // A fetch that is genuinely running. The guard is that the flags are still false *during* the request
  // and true once the answer has landed — so the request is left hanging until the test looks.
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  globalThis.fetch = async (url) => {
    asked.push(url);
    if (url.startsWith("/add")) {
      await gate;
      return json({ job: "a1", running: true, phase: "reading", added: 0, events: [], seen: 0 });
    }
    return json({ idle: true, running: false });
  };
  try {
    const flow = harness(store);
    // Not awaited: a running fetch's promise only settles when the fetch ends, and this one doesn't.
    const watching = flow.resumeAdd();

    await Promise.resolve();
    assert.deepEqual(asked, ["/add"], "the resume asked the server, as it always does");
    assert.equal(store.get("fetching"), false, "and the page stayed unlocked while the answer was out");
    assert.equal(store.get("addRunning"), false, "including the flag the bar's Cancel reads");

    release();
    // The flags are published from the `ready` continuation, one microtask after the answer.
    for (let i = 0; i < 10 && store.get("addRunning") !== true; i += 1) await new Promise((r) => setTimeout(r, 0));
    assert.equal(store.get("addRunning"), true, "a fetch the server confirmed does give the bar a Cancel");
    assert.equal(store.get("fetching"), true, "and a fetch still reading pages does lock the add side");

    flow.abortInFlight();
    await watching;
  } finally {
    release?.();
    globalThis.fetch = previous;
    emptyPage();
  }
});

// ---- "Ask again" on a clip whose link Medal refused ----
//
// The button clears the card's refusal before it asks, so that the grid responds at once. That makes
// it a promise, and a promise the page has to be able to take back: a card left without its mark reads
// as queued and working when the ask never reached a job, and nothing else in the app will ever offer
// that clip again on its own.

/** A clip Medal has refused, in the shape the page holds it. */
const refusedClip = () => ({
  link: "https://medal.tv/clips/aAAAAAAAAAAAAAAAA",
  title: "A clip",
  url: "",
  linkFailed: true,
  linkFailedAt: "2026-01-01T00:00:00.000Z",
});

/**
 * A flow following a running fetch, so `askAgainLink` takes the join path rather than starting one.
 *
 * `post` is what the join request answers with, and `renders` counts the repaints the flow asks for.
 */
async function withRunningFetch(post) {
  const store = createStore({ fetching: false, saving: false, addRunning: false });
  const previous = globalThis.fetch;
  const asked = [];
  const statuses = [];
  let renders = 0;
  globalThis.fetch = async (url, options = {}) => {
    const method = (options.method || "get").toUpperCase();
    asked.push(method);
    if (method === "POST") return post();
    return json({ job: "j1", state: "running", running: true, phase: "reading", events: [], seen: 0 });
  };
  const flow = createFetchFlow({
    store,
    linksBox: { value: "" },
    ui: {
      setStatus: (message) => statuses.push(message),
      setProgress: () => {},
      setClipSize: () => {},
      setClipUrl: () => {},
      render: () => {
        renders += 1;
      },
      resetPage: () => {},
    },
  });
  emptyPage();
  // Not awaited: `follow` resolves only when the job ends, and this job never does. The handle is
  // installed synchronously, so one tick is enough for `askAgainLink` to see a running fetch.
  void flow.resumeAdd();
  await new Promise((resolve) => setImmediate(resolve));
  return {
    flow,
    asked,
    statuses,
    renderCount: () => renders,
    restore: () => {
      // Stop the watch as well as the fetch: the poll runs on real timers, and a
      // test that leaves one running keeps the process alive after its assertions are done.
      flow.abortInFlight();
      globalThis.fetch = previous;
    },
  };
}

test("a refused ask-again puts the card's mark back and says so", async () => {
  const clip = refusedClip();
  state.clips = [clip];
  const h = await withRunningFetch(() => json({ error: "This server is stopping. Try again once it has restarted." }, 503));
  try {
    await h.flow.askAgainLink(clip);

    assert.equal(clip.linkFailed, true, "the refusal is back, so the card is honest again");
    assert.equal(clip.linkFailedAt, "2026-01-01T00:00:00.000Z", "with the time it had, not a fresh one");
    assert.match(h.statuses.at(-1) ?? "", /stopping/, "and the user is told why nothing happened");
  } finally {
    h.restore();
    emptyPage();
  }
});

test("an ask-again that reached no job also puts the mark back", async () => {
  const clip = refusedClip();
  state.clips = [clip];
  const h = await withRunningFetch(() => json({ idle: true, running: false }));
  try {
    await h.flow.askAgainLink(clip);
    assert.equal(clip.linkFailed, true, "an idle answer is not a queued clip");
    assert.ok(h.statuses.length, "and it is reported rather than silent");
  } finally {
    h.restore();
    emptyPage();
  }
});

test("a successful ask-again leaves the mark cleared", async () => {
  const clip = refusedClip();
  state.clips = [clip];
  const h = await withRunningFetch(() =>
    json({ job: "j1", state: "running", running: true, phase: "reading", events: [], seen: 0 }),
  );
  try {
    const outcome = await h.flow.askAgainLink(clip);
    assert.equal(outcome?.status, "ok");
    assert.equal(clip.linkFailed, false, "the clip is genuinely being asked about again");
    assert.equal(clip.linkFailedAt, "");
  } finally {
    h.restore();
    emptyPage();
  }
});

test("an ask-again that starts its own fetch and gets no job also puts the mark back", async () => {
  const clip = refusedClip();
  state.clips = [clip];
  // No running fetch, so `askAgainLink` starts one of its own — the branch the join tests above never
  // reach. The server refuses it, so nothing will ever chase this clip's link.
  const store = createStore({ fetching: false, saving: false, addRunning: false });
  const previous = globalThis.fetch;
  const statuses = [];
  globalThis.fetch = async () => json({ error: "This server is stopping. Try again once it has restarted." }, 503);
  try {
    const flow = createFetchFlow({
      store,
      linksBox: { value: "" },
      ui: {
        setStatus: (message) => statuses.push(message),
        setProgress: () => {},
        setClipSize: () => {},
        setClipUrl: () => {},
        render: () => {},
        resetPage: () => {},
      },
    });
    await flow.askAgainLink(clip);

    assert.equal(clip.linkFailed, true, "a fetch that never started is not a queued clip");
    assert.equal(clip.linkFailedAt, "2026-01-01T00:00:00.000Z", "with the time it had, not a fresh one");
    assert.match(statuses.at(-1) ?? "", /stopping/, "and the user is told why nothing happened");
  } finally {
    globalThis.fetch = previous;
    emptyPage();
  }
});

test("an ask-again that landed in a new fetch re-attaches and keeps the mark cleared", async () => {
  const clip = refusedClip();
  state.clips = [clip];
  // The watched job answers the GET, then the join says the clips went into a *different* job — the
  // watched one finished in the gap. The clip is safe; the page's watch is what's stale.
  const h = await withRunningFetch(() =>
    json({ job: "j2", state: "running", running: true, phase: "reading", events: [], seen: 0 }),
  );
  try {
    // Not awaited either, for the same reason: re-attaching follows a job that is still running.
    void h.flow.askAgainLink(clip);
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(clip.linkFailed, false, "the ask worked, so the card must not look refused again");
    assert.deepEqual(h.asked, ["GET", "POST", "GET"], "and the page asked after the new fetch");
  } finally {
    h.restore();
    emptyPage();
  }
});
