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

const json = (value) =>
  new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });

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
