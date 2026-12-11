import { test } from "node:test";
import assert from "node:assert/strict";

import { createFetchFlow } from "../../public/js/app/fetch-flow.js";
import { createSaveFlow } from "../../public/js/app/save-flow.js";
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

const freshStore = () =>
  createStore({ fetching: false, saving: false, sizing: false, linksFrozen: false, linkPassRunning: false });

test("the fetch flow loads with no DOM and exposes the page's controls", () => {
  const store = freshStore();
  const fetch = createFetchFlow({ store, grid: {} });
  // The handlers and lifecycle hooks main.js wires to buttons and the boot sequence.
  for (const fn of [
    "onFetchClicked",
    "resumeScrape",
    "releaseScrape",
    "probeClipSizes",
    "resolveMissingLinks",
    "missingLinks",
    "abortInFlight",
    "stopEverything",
  ]) {
    assert.equal(typeof fetch[fn], "function", `${fn} must be callable`);
  }
  // With nothing running, nothing is busy and no links are missing.
  assert.deepEqual(store.all(), {
    fetching: false,
    saving: false,
    sizing: false,
    linksFrozen: false,
    linkPassRunning: false,
  });
  assert.deepEqual(fetch.missingLinks(), []);
});

test("the save flow loads with no DOM and exposes the page's controls", () => {
  const store = freshStore();
  const save = createSaveFlow({ store, grid: {}, selectedClips: () => [] });
  assert.deepEqual(save.retryableClips(), [], "a fresh flow offers nothing to retry");
  assert.equal(store.get("saving"), false, "a fresh flow is not mid-save");
  for (const fn of [
    "onSaveClicked",
    "onRetryFailedClicked",
    "startSave",
    "resumeSave",
    "startJobWatch",
    "stopJobWatch",
    "refreshJobWatches",
    "resetRetry",
  ]) {
    assert.equal(typeof save[fn], "function", `${fn} must be callable`);
  }
});

test("the two flows share one store and no longer reach each other", () => {
  const store = freshStore();
  // Built in either order, with no lazy arrow between them: the only thing they share is the store.
  const save = createSaveFlow({ store, grid: {}, selectedClips: () => [] });
  const fetch = createFetchFlow({ store, grid: {}, resetRetry: () => save.resetRetry() });

  // A flag one flow owns is not disturbed by the other being built or torn down.
  store.set({ fetching: true });
  save.stopJobWatch();
  fetch.stopEverything();
  assert.equal(store.get("fetching"), false, "stopEverything publishes the fetch side's flags back to idle");
  assert.equal(store.get("saving"), false);
});
