import { test } from "node:test";
import assert from "node:assert/strict";

import { createFetchFlow } from "../../public/js/app/fetch-flow.js";
import { createSaveFlow } from "../../public/js/app/save-flow.js";
import { state } from "../../public/js/app/state.js";
import { createStore } from "../../public/js/lib/store.js";
import { createQueueSync } from "../../public/js/app/queue.js";

// The fetch and save flows were moved out of main.js so they can be driven from a test with no page.
// That only holds if importing the modules costs nothing but the module graph itself — no `document`,
// no `window`, no live DOM at import time — and if each factory hands back the controls the page
// wires up. This is the guard for that: it loads both in bare Node (which has neither a DOM nor the
// `@shared/` import map) and checks the surface the page relies on. If a future edit reaches for
// `document` at module scope, or renames a method main.js calls, this fails here rather than as a
// blank page in the browser.
//
// The flags the page keys off no longer come back as methods on the flow — each flow *publishes*
// them to the shared store it's handed. So a fresh flow must leave every flag it owns false, and the
// store is the only channel through which the page learns what's running.

const freshStore = () => createStore({ fetching: false, saving: false, addRunning: false });

test("the fetch flow loads with no DOM and exposes the page's controls", () => {
  const store = freshStore();
  const fetch = createFetchFlow({ store });
  // The handlers and lifecycle hooks main.js wires to buttons and the boot sequence.
  for (const fn of [
    "onFetchClicked",
    "stopFetch",
    "resumeAdd",
    "sweep",
    "askAgainLink",
    "abortInFlight",
    "onQueueCleared",
  ]) {
    assert.equal(typeof fetch[fn], "function", `${fn} must be callable`);
  }
  // With nothing running, nothing is busy.
  assert.deepEqual(store.all(), { fetching: false, saving: false, addRunning: false });
});

test("the save flow loads with no DOM and exposes the page's controls", () => {
  const store = freshStore();
  const save = createSaveFlow({ store, grid: {}, selectedClips: () => [] });
  assert.equal(store.get("saving"), false, "a fresh flow is not mid-save");
  for (const fn of [
    "onSaveClicked",
    "startSave",
    "resumeSave",
    "startJobWatch",
    "stopJobWatch",
    "refreshJobWatches",
  ]) {
    assert.equal(typeof save[fn], "function", `${fn} must be callable`);
  }
});

test("a Download press stamps each clip with its position in the batch", async () => {
  // `clipState` can only call a clip "downloading" when its `index` matches an in-flight task in the
  // snapshot's `active` list. The clips a Download press takes are the ones the user fetched, and
  // those carry no index — so without stamping, the "Downloading" state filter stayed at 0 for a batch this
  // page started itself, even though the resume path (which rebuilds from the server's indexed cards)
  // got it right. The server numbers the clips it's sent in the order it's sent them, so the stamp is
  // simply the clip's position in the array handed to `startSave`.
  const store = freshStore();
  const clips = [
    { link: "https://medal.tv/clips/a", title: "A" },
    { link: "https://medal.tv/clips/b", title: "B" },
    { link: "https://medal.tv/clips/c", title: "C" },
  ];
  const previous = globalThis.fetch;
  let save;
  // A batch that has already finished: `running: false` settles the watch on the first answer, so the
  // flow returns without a poll loop.
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ job: "j1", total: 3, done: 3, failed: 0, running: false, active: [], clips: [] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  try {
    save = createSaveFlow({
      store,
      grid: { flushPending: async () => {} },
      selectedClips: () => clips,
      adoptStoredQueue: async () => {},
    });
    await save.startSave(clips);
  } finally {
    // `leaveSavingState` restarts the idle watch, whose timer would keep the test process alive.
    save.stopJobWatch();
    globalThis.fetch = previous;
  }
  assert.deepEqual(clips.map((clip) => clip.index), [0, 1, 2]);
});

test("a Download press clears the batch position a saved clip kept from an earlier batch", async () => {
  // `index` is page-only and survives a save, so a clip that saved in an earlier batch keeps the
  // position it had there. If a later batch reuses that position, the renderer — which calls a clip
  // "downloading" whenever its `index` matches an in-flight task — lights up the unrelated saved clip
  // as if it were downloading. The fix wipes every clip's `index` before stamping the new batch, so
  // only the current batch's clips carry one. This is the guard: a done clip holding a stale index
  // must have it cleared by a press that doesn't take it.
  const store = freshStore();
  const clips = [
    { link: "https://medal.tv/clips/a", title: "A" },
    { link: "https://medal.tv/clips/b", title: "B" },
  ];
  // A clip already saved, still carrying position 0 from the batch that saved it.
  const saved = { link: "https://medal.tv/clips/z", title: "Z", savedAs: "z.mp4", index: 0 };
  state.clips = clips;
  state.done = [saved];

  const previous = globalThis.fetch;
  let save;
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ job: "j1", total: 2, done: 2, failed: 0, running: false, active: [], clips: [] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  try {
    save = createSaveFlow({
      store,
      grid: { flushPending: async () => {} },
      selectedClips: () => clips,
      adoptStoredQueue: async () => {},
    });
    await save.startSave(clips);
  } finally {
    save.stopJobWatch();
    state.clips = [];
    state.done = [];
    globalThis.fetch = previous;
  }

  // The batch's own clips carry their new positions...
  assert.deepEqual(clips.map((clip) => clip.index), [0, 1]);
  // ...and the saved clip that was not part of this batch no longer carries its stale one.
  assert.equal(saved.index, undefined, "a clip outside the batch must not keep a batch position");
});

test("a batch that finishes tells the other tabs the grid changed", async () => {
  // A save is the biggest change the grid ever makes — every clip it took leaves the queue and lands
  // in the record — and it was the only grid change that went unannounced. The scheduler announces
  // every add, remove, tick and clear, and a sibling tab re-reads on that announcement and nothing
  // else. So a tab that never attached to the batch kept showing the grid from before it: the saved
  // clips still queued, and a "Done this session" fold still saying nothing had ever been saved. It
  // can't wait for the idle watch either — that asks every five seconds, and a short batch is long
  // over before a tick lands.
  const store = freshStore();
  const clips = [{ link: "https://medal.tv/clips/a", title: "A" }];
  let announced = 0;
  let adopted = 0;
  const previous = globalThis.fetch;
  let save;
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ job: "j1", total: 1, done: 1, failed: 0, running: false, active: [], clips: [] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  try {
    save = createSaveFlow({
      store,
      grid: { flushPending: async () => {} },
      selectedClips: () => clips,
      adoptStoredQueue: async () => {
        adopted += 1;
      },
      announceQueue: () => {
        announced += 1;
      },
    });
    await save.startSave(clips);
  } finally {
    save.stopJobWatch();
    globalThis.fetch = previous;
  }
  assert.equal(adopted, 1, "the page restores its own grid from the server");
  assert.equal(announced, 1, "and announces the change, so a sibling tab restores its own");
});

test("the two flows share one store and no longer reach each other", () => {
  const store = freshStore();
  // Built in either order, with no lazy arrow between them: the only thing they share is the store.
  const save = createSaveFlow({ store, grid: {}, selectedClips: () => [] });
  const fetch = createFetchFlow({ store });

  // A flag one flow owns is not disturbed by the other being built or torn down.
  store.set({ fetching: true, addRunning: true });
  save.stopJobWatch();
  assert.equal(store.get("fetching"), true, "the save's teardown leaves the fetch's flags alone");
  assert.equal(store.get("addRunning"), true);
  assert.equal(store.get("saving"), false);

  // And a cleared queue takes the fetch's own flags back to idle without the save being involved.
  fetch.onQueueCleared();
  assert.deepEqual(store.all(), { fetching: false, saving: false, addRunning: false });
});

test("a second Download press while a batch is running does not unlock the page", async () => {
  // "Retry N failed" in the finished card calls `startSave` directly, and the card is visible while a
  // batch is still running as long as the queue has drained — so it is the one retry entry point that
  // does not go through `onSaveClicked`'s "already saving? cancel instead" branch. A second press used
  // to reach the server a second time, take the 409, and let `followSave`'s busy branch run
  // `leaveSavingState`, which drops this page's handle on the live batch: the bar vanishes, the button
  // flips back to "Download", the rows unlock, and the batch can no longer be cancelled from here.
  const store = freshStore();
  const clips = [{ link: "https://medal.tv/clips/a", title: "A" }];
  let posts = 0;
  let running = true;
  const previous = globalThis.fetch;
  let save;
  globalThis.fetch = async (_url, init) => {
    const starting = String(init?.method ?? "GET").toUpperCase() === "POST";
    if (starting) posts += 1;
    // The server's real answer to a second batch while one is running: `409`, which is what makes the
    // page give up its handle.
    return new Response(
      JSON.stringify({ job: "j1", total: 1, done: 0, failed: 0, running, active: [{ index: 0 }], clips: [] }),
      { status: starting && posts > 1 ? 409 : 200, headers: { "content-type": "application/json" } },
    );
  };
  const settle = () => new Promise((resolve) => setTimeout(resolve, 1_800));
  try {
    save = createSaveFlow({
      store,
      grid: { flushPending: async () => {} },
      selectedClips: () => clips,
      adoptStoredQueue: async () => {},
    });
    // Neither press is awaited: while a batch runs, `startSave` does not return.
    void save.startSave(clips);
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(store.get("saving"), true, "the first press must have locked the page");
    assert.equal(posts, 1, "the first press should have asked for exactly one batch");

    void save.startSave(clips);
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(store.get("saving"), true, "a second press must not unlock a running batch");
    assert.equal(posts, 1, "a second press must not ask the server for a second batch");
  } finally {
    // Ends the batch so both poll loops release their timers before the process exits.
    running = false;
    if (save) await settle();
    save?.stopJobWatch();
    globalThis.fetch = previous;
  }
});

test("a boot resume cannot attach over a local save", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const clips = [{ link: "https://medal.tv/clips/a", title: "A" }];
  const store = createStore({ fetching: false, saving: false, addRunning: false });
  const snapshot = { job: "j1", total: 1, done: 0, failed: 0, running: true, active: [], clips: [] };
  const response = (value) => new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });
  const requests = [];
  let running = true;
  let resumeAnswered = false;
  let releaseResume;
  const resumeGate = new Promise((resolve) => { releaseResume = resolve; });
  const previous = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const method = String(init.method ?? "GET").toUpperCase();
    requests.push(`${method} ${url}`);
    if (method === "POST" && url === "/download") return response(snapshot);
    if (method === "GET" && url === "/download") {
      if (!resumeAnswered) return resumeGate.then(() => response(snapshot));
      return response({ idle: true, running: false });
    }
    if (method === "GET" && url.startsWith("/download?job=")) return response({ ...snapshot, running });
    if (url === "/queue") return response({ clips: [], done: [] });
    return response({ idle: true, running: false });
  };
  const save = createSaveFlow({
    store,
    grid: { flushPending: async () => {} },
    selectedClips: () => clips,
    adoptStoredQueue: async () => {},
  });
  state.clips = clips;
  state.done = [];
  try {
    const resuming = save.resumeSave();
    const starting = save.startSave(clips);
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    resumeAnswered = true;
    releaseResume();
    await resuming;

    running = false;
    t.mock.timers.tick(1_500);
    await starting;
    assert.equal(requests.filter((request) => request.startsWith("GET /download?job=")).length, 1, "only the local save may poll the batch");
  } finally {
    running = false;
    save.stopJobWatch();
    globalThis.fetch = previous;
    state.clips = [];
    state.done = [];
  }
});

test("a saved-card read that lands after the batch ended does not shrink the record", async () => {
  // Mid-batch the snapshot only says *how many* clips have landed, so the page re-reads `GET /queue`
  // to get the cards themselves. `mergeSavedLists` rebuilds the record from exactly the cards it was
  // handed — so a read that started when one clip had landed, and answered after the batch had ended
  // and `drainSave` had re-adopted the complete grid, would put a one-row record over a three-row one.
  // The last clips of the batch disappear from "Done this session" with nothing to indicate they were
  // ever there.
  const store = freshStore();
  const card = (n) => ({ link: `https://medal.tv/clips/s${n}`, title: `S${n}`, savedAs: `s${n}.mp4`, doneId: `d${n}` });
  const staleLists = { clips: [], done: [card(1)] };
  const finalLists = { clips: [], done: [card(1), card(2), card(3)] };

  /** Resolved once the test lets the held `GET /queue` answer. */
  let releaseStaleRead;
  const staleRead = new Promise((resolve) => {
    releaseStaleRead = resolve;
  });
  let snapshot = { job: "j1", total: 3, done: 1, failed: 0, running: true, active: [{ index: 0 }], clips: [] };

  const previous = globalThis.fetch;
  const savedClips = state.clips;
  const savedDone = state.done;
  let save;
  let adopted;
  const adoptedSettled = new Promise((resolve) => {
    adopted = resolve;
  });
  state.clips = [{ link: "https://medal.tv/clips/a", title: "A" }];
  state.done = [];
  globalThis.fetch = async (url) => {
    if (String(url).startsWith("/queue")) {
      await staleRead;
      return new Response(JSON.stringify(staleLists), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify(snapshot), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    save = createSaveFlow({
      store,
      grid: { flushPending: async () => {} },
      selectedClips: () => state.clips,
      adoptStoredQueue: async () => {
        // What `drainSave` does once the batch is over: lay the server's complete grid over the page.
        state.clips = finalLists.clips;
        state.done = finalLists.done;
        adopted();
      },
    });
    void save.startSave(state.clips);
    // Let the POST answer and the saved-card read get into flight.
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(store.get("saving"), true, "the batch should still be running");

    // The batch ends, and the page re-adopts the whole grid.
    snapshot = { job: "j1", total: 3, done: 3, failed: 0, running: false, active: [], clips: finalLists.done };
    save.refreshJobWatches();
    await adoptedSettled;
    assert.equal(state.done.length, 3, "the re-read should have drawn the complete record");

    // Now the read that started a clip in finally answers.
    releaseStaleRead();
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(state.done.length, 3, "a stale read must not replace the record with a shorter one");
  } finally {
    save?.stopJobWatch();
    state.clips = savedClips;
    state.done = savedDone;
    globalThis.fetch = previous;
  }
});

test("a new batch resets the saved-card read cursor", async () => {
  const store = freshStore();
  const clips = [{ link: "https://medal.tv/clips/a", title: "A" }];
  const previous = globalThis.fetch;
  const savedClips = state.clips;
  const savedDone = state.done;
  const response = (value) => new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });
  let snapshot = { job: "j1", total: 1, done: 1, failed: 0, running: true, active: [], clips: [] };
  let queueReads = 0;
  globalThis.fetch = async (url, init = {}) => {
    const method = String(init.method ?? "GET").toUpperCase();
    if (method === "POST" && url === "/download") return response(snapshot);
    if (method === "GET" && String(url).startsWith("/download?job=")) return response({ ...snapshot, running: false });
    if (url === "/queue") {
      queueReads += 1;
      return response({ clips: [], done: [] });
    }
    return response({ idle: true, running: false });
  };
  const save = createSaveFlow({
    store,
    grid: { flushPending: async () => {} },
    selectedClips: () => clips,
    adoptStoredQueue: async () => {},
  });
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  state.clips = clips;
  state.done = [];
  try {
    const first = save.startSave(clips);
    await settle();
    await settle();
    save.refreshJobWatches();
    await first;
    await settle();
    const afterFirst = queueReads;

    snapshot = { job: "j2", total: 1, done: 1, failed: 0, running: true, active: [], clips: [] };
    const second = save.startSave(clips);
    await settle();
    await settle();
    save.refreshJobWatches();
    await second;
    await settle();
    assert.ok(queueReads > afterFirst, "the second batch must read saved cards even when its done count matches the first");
  } finally {
    save.stopJobWatch();
    state.clips = savedClips;
    state.done = savedDone;
    globalThis.fetch = previous;
  }
});

test("a refused queue flush prevents the download", async () => {
  const store = freshStore();
  const clips = [{ link: "https://medal.tv/clips/a", title: "A" }];
  const previous = globalThis.fetch;
  const savedClips = state.clips;
  const savedDone = state.done;
  let downloads = 0;
  let status = "";
  globalThis.fetch = async (url, init = {}) => {
    const method = String(init.method ?? "GET").toUpperCase();
    if (url === "/queue") return new Response("unavailable", { status: 503 });
    if (method === "POST" && url === "/download") {
      downloads += 1;
      return new Response(JSON.stringify({ job: "j1", total: 1, done: 0, failed: 0, running: false, active: [], clips: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ idle: true, running: false }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const sync = createQueueSync();
  const save = createSaveFlow({
    store,
    grid: sync,
    selectedClips: () => clips,
    ui: { setStatus: (message) => { status = message; } },
  });
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  state.clips = clips;
  state.done = [];
  try {
    sync.addClips(clips);
    await settle();
    await settle();
    await save.startSave(clips);
    assert.equal(downloads, 0, "an unsaved queue change must not be followed by a batch");
    assert.match(status, /couldn't be saved/i);
  } finally {
    sync.stopPending();
    save.stopJobWatch();
    state.clips = savedClips;
    state.done = savedDone;
    globalThis.fetch = previous;
  }
});

test("a saved-card read requested during another read is not dropped", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const store = freshStore();
  const clips = [
    { link: "https://medal.tv/clips/a", title: "A" },
    { link: "https://medal.tv/clips/b", title: "B" },
  ];
  const previous = globalThis.fetch;
  const savedClips = state.clips;
  const savedDone = state.done;
  const response = (value) => new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });
  const card = (name) => ({ link: `https://medal.tv/clips/${name}`, title: name, savedAs: `${name}.mp4`, doneId: `done-${name}` });
  let snapshot = { job: "j1", total: 2, done: 1, failed: 0, running: true, active: [], clips: [] };
  let queueReads = 0;
  let secondApplied = false;
  let releaseFirst = () => {};
  const firstRead = new Promise((resolve) => { releaseFirst = resolve; });
  globalThis.fetch = async (url, init = {}) => {
    const method = String(init.method ?? "GET").toUpperCase();
    if (method === "POST" && url === "/download") return response(snapshot);
    if (method === "GET" && String(url).startsWith("/download?job=")) return response(snapshot);
    if (url === "/queue") {
      queueReads += 1;
      if (queueReads === 1) await firstRead;
      return response({ clips: [], done: queueReads === 1 ? [card("a")] : [card("a"), card("b")] });
    }
    return response({ idle: true, running: false });
  };
  const save = createSaveFlow({
    store,
    grid: { flushPending: async () => {} },
    selectedClips: () => clips,
    adoptStoredQueue: async () => {},
    ui: { setSaveState: (snapshot) => { if (snapshot.done === 2) secondApplied = true; } },
  });
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  state.clips = clips;
  state.done = [];
  try {
    const finished = save.startSave(clips);
    await settle();
    await settle();
    assert.equal(queueReads, 1);

    snapshot = { ...snapshot, done: 2 };
    for (let i = 0; i < 5 && !secondApplied; i += 1) {
      save.refreshJobWatches();
      t.mock.timers.tick(1_500);
      await settle();
    }
    const overlapped = secondApplied;
    releaseFirst();
    await settle();
    await settle();

    snapshot = { ...snapshot, running: false };
    for (let i = 0; i < 5; i += 1) {
      save.refreshJobWatches();
      t.mock.timers.tick(1_500);
      await settle();
    }
    await finished;
    assert.equal(overlapped, true, "the second snapshot must be applied while the first read is held");
    assert.equal(queueReads, 2, "the newer saved-card count must trigger a follow-up read");
    assert.equal(state.done.length, 2, "both saved cards must reach the page");
  } finally {
    releaseFirst();
    save.stopJobWatch();
    state.clips = savedClips;
    state.done = savedDone;
    globalThis.fetch = previous;
  }
});
