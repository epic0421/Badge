import { test } from "node:test";
import assert from "node:assert/strict";

import { createFetchFlow } from "../../public/js/app/fetch-flow.js";
import { createSaveFlow } from "../../public/js/app/save-flow.js";
import { state } from "../../public/js/app/state.js";
import { createStore } from "../../public/js/lib/store.js";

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
  // those carry no index — so without stamping, the "Downloading" chip stayed at 0 for a batch this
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
