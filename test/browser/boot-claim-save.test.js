import { test } from "node:test";
import assert from "node:assert/strict";

import { createSaveFlow } from "../../public/js/app/save-flow.js";
import { createStore } from "../../public/js/lib/store.js";
import { state } from "../../public/js/app/state.js";

// A page that loads while a download is running server-side locks the Download button and the filename
// panel from its first frame, on the server's word read out of the markup (see ./boot-locks.js). That
// claim is spent only when this page's own probe answers — `onSaveAnswer`.
//
// `lookForRunningSave` has two exits that spend it and a third that doesn't. A batch that finished in
// the moment between the request and the answer is `attached` but not `running`: it takes neither the
// idle branch nor the saving state, and the claim was never handed back. The page kept a disabled
// Download button and a locked filename panel with nothing running, and only a reload cleared it.

const json = (value) =>
  new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });

test("a failed save probe does not spend the boot claim", async () => {
  state.clips = [];
  state.done = [];
  const previous = globalThis.fetch;
  globalThis.fetch = async () => new Response("down", { status: 503 });
  let saveAnswers = 0;
  const save = createSaveFlow({
    store: createStore({ fetching: false, saving: false }),
    grid: { flushPending: async () => {} },
    ui: {
      setStatus: () => {},
      setProgress: () => {},
      setSaveButtonMode: () => {},
      setSaveState: () => {},
      render: () => {},
      resetPage: () => {},
      onSaveAnswer: () => {
        saveAnswers += 1;
      },
    },
    selectedClips: () => [],
  });
  try {
    await save.resumeSave();
    assert.equal(saveAnswers, 0, "a 503 is not proof that the server job ended");
  } finally {
    save.stopJobWatch();
    globalThis.fetch = previous;
    state.clips = [];
    state.done = [];
  }
});

test("a save found already finished still spends the boot claim on `saving`", async () => {
  state.clips = [];
  state.done = [];
  const previous = globalThis.fetch;
  // Attached, and already over by the time the answer is read.
  globalThis.fetch = async () =>
    json({ job: "j1", state: "finished", running: false, total: 2, done: 2, failed: 0, active: [], clips: [], events: [], seen: 0 });

  let saveAnswers = 0;
  const save = createSaveFlow({
    store: createStore({ fetching: false, saving: false }),
    grid: { flushPending: async () => {} },
    ui: {
      setStatus: () => {},
      setProgress: () => {},
      setSaveButtonMode: () => {},
      setSaveState: () => {},
      render: () => {},
      resetPage: () => {},
      revealGrid: () => {},
      onSaveAnswer: () => {
        saveAnswers += 1;
      },
    },
    selectedClips: () => [],
  });

  try {
    await save.resumeSave();
    assert.equal(
      saveAnswers,
      1,
      "a batch this page found and followed has to retire the boot claim, or the page stays locked with nothing running",
    );
  } finally {
    save.stopJobWatch();
    globalThis.fetch = previous;
    state.clips = [];
    state.done = [];
  }
});
