import { test } from "node:test";
import assert from "node:assert/strict";

import { createFetchFlow } from "../../public/js/app/fetch-flow.js";
import { createSaveFlow } from "../../public/js/app/save-flow.js";

// The fetch and save flows were moved out of main.js so they can be driven from a test with no page.
// That only holds if importing the modules costs nothing but the module graph itself — no `document`,
// no `window`, no live DOM at import time — and if each factory hands back the controls the page
// wires up. This is the guard for that: it loads both in bare Node (which has neither a DOM nor the
// `@shared/` import map) and checks the surface the page relies on. If a future edit reaches for
// `document` at module scope, or renames a method main.js calls, this fails here rather than as a
// blank page in the browser.

test("the fetch flow loads with no DOM and exposes the page's controls", () => {
  const fetch = createFetchFlow({});
  // The state the page reads to keep its buttons honest.
  for (const probe of ["isFetching", "isSizing", "isLinkPassRunning", "isLinksFrozen"]) {
    assert.equal(typeof fetch[probe], "function", `${probe} must be callable`);
    assert.equal(typeof fetch[probe](), "boolean", `${probe} must answer true/false`);
  }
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
  assert.equal(fetch.isFetching(), false);
  assert.equal(fetch.isSizing(), false);
  assert.equal(fetch.isLinksFrozen(), false);
  assert.deepEqual(fetch.missingLinks(), []);
});

test("the save flow loads with no DOM and exposes the page's controls", () => {
  const save = createSaveFlow({});
  assert.equal(typeof save.isSaving, "function");
  assert.equal(save.isSaving(), false, "a fresh flow is not mid-save");
  assert.deepEqual(save.retryableClips(), [], "a fresh flow offers nothing to retry");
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
