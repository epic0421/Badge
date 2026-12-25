import { test } from "node:test";
import assert from "node:assert/strict";

import { createBootLocks, readBootJobFacts } from "../../public/js/app/boot-locks.js";

// Reload halfway through a fetch and the job carries on server-side, so the page that comes back has
// to be locked from its first frame. The store cannot say that — it only learns about a job once a flow
// has asked the server and been answered — and its subscriber fires the instant it registers with the
// "nothing running" answer it happens to hold. These pin the two halves of the fix: the facts come out
// of the metas the server stamped, and the claim they justify is only handed back once this page's own
// probe has answered.
//
// Run in bare Node, so the "document" is a handful of objects and the controls are plain ones. Nothing
// here touches a real DOM, which is also the point: the module must not need one until it is called.

/** A document whose only job is to answer `querySelector` for the two job metas. */
function fakeDoc({ add = "", save = "" } = {}) {
  const metas = {
    'meta[name="badge:running-add"]': { getAttribute: () => add },
    'meta[name="badge:running-save"]': { getAttribute: () => save },
  };
  return { querySelector: (selector) => metas[selector] ?? null };
}

const fakeElements = () => ({
  linksBox: { disabled: false },
  addButton: { disabled: false },
  clearTextButton: { disabled: false },
  clearQueueButton: { disabled: false },
  downloadButton: { hidden: false },
  cancelFetchButton: { hidden: true },
});

test("an idle page reads no job out of the markup and claims nothing", () => {
  const facts = readBootJobFacts(fakeDoc());
  assert.deepEqual(facts, { addPhase: null, addFetching: false, addRunning: false, saveRunning: false });

  const elements = fakeElements();
  const locks = createBootLocks({ elements, doc: fakeDoc() });
  locks.apply();

  // Nothing was running, so nothing may be locked: `apply` must leave the served markup alone.
  assert.equal(elements.linksBox.disabled, false);
  assert.equal(elements.addButton.disabled, false);
  assert.equal(elements.clearTextButton.disabled, false);
  assert.equal(elements.downloadButton.hidden, false);
  assert.equal(elements.cancelFetchButton.hidden, true);
  assert.deepEqual(locks.effective({ fetching: false, saving: false, addRunning: false }), {
    fetching: false,
    saving: false,
    addRunning: false,
  });
  assert.equal(locks.releaseAdd(), false, "an idle page has no add claim to drop");
  assert.equal(locks.releaseSave(), false, "an idle page has no save claim to drop");
});

test("a fetch that is still adding clips locks the links box and swaps the bar's button", () => {
  const doc = fakeDoc({ add: "reading" });
  assert.deepEqual(readBootJobFacts(doc), {
    addPhase: "reading",
    addFetching: true,
    addRunning: true,
    saveRunning: false,
  });

  const elements = fakeElements();
  const locks = createBootLocks({ elements, doc });
  locks.apply();

  assert.equal(elements.linksBox.disabled, true);
  assert.equal(elements.addButton.disabled, true);
  assert.equal(elements.clearTextButton.disabled, true);
  assert.equal(elements.cancelFetchButton.hidden, false, "Cancel is the one control that stays live");
  assert.equal(elements.downloadButton.hidden, true);

  // The store's honest "nothing" must not undo the server's answer.
  assert.deepEqual(locks.effective({ fetching: false, saving: false, addRunning: false }), {
    fetching: true,
    saving: false,
    addRunning: true,
  });
});

test("a fetch that is only measuring sizes locks the buttons but not the links box", () => {
  const doc = fakeDoc({ add: "sizing" });
  assert.equal(readBootJobFacts(doc).addFetching, false, "sizing can no longer put clips on the grid");

  const elements = fakeElements();
  const locks = createBootLocks({ elements, doc });
  locks.apply();

  assert.equal(elements.linksBox.disabled, false);
  assert.equal(elements.addButton.disabled, true);
  assert.equal(elements.clearTextButton.disabled, true);
  assert.equal(elements.clearQueueButton.disabled, true);
  assert.equal(elements.cancelFetchButton.hidden, false, "the job is still running, so Cancel is still wanted");
  assert.equal(elements.downloadButton.hidden, true);

  const flags = locks.effective({ fetching: false, saving: false, addRunning: false });
  assert.equal(flags.fetching, false, "sizing does not lock the links box");
  assert.equal(flags.addRunning, true, "the running job still owns the action buttons");
});

test("a running download locks the file name section and nothing on the add side", () => {
  const doc = fakeDoc({ save: "running" });
  assert.equal(readBootJobFacts(doc).saveRunning, true);

  const elements = fakeElements();
  const locked = [];
  const locks = createBootLocks({ elements, doc, filenameLock: (value) => locked.push(value) });
  locks.apply();

  assert.deepEqual(locked, [true]);
  assert.equal(elements.linksBox.disabled, false, "a save leaves the box open for typing the next batch");
  assert.equal(elements.addButton.disabled, true, "but not for starting one");
  assert.equal(elements.clearTextButton.disabled, true);
  assert.equal(elements.cancelFetchButton.hidden, true, "a save has its own Cancel, in the panel");
  assert.equal(elements.downloadButton.hidden, false);
  assert.equal(locks.effective({ fetching: false, saving: false, addRunning: false }).saving, true);
});

test("a finished add phase does not claim a fetch during a download", () => {
  const doc = fakeDoc({ add: "done", save: "running" });
  assert.deepEqual(readBootJobFacts(doc), {
    addPhase: null,
    addFetching: false,
    addRunning: false,
    saveRunning: true,
  });

  const elements = fakeElements();
  const locks = createBootLocks({ elements, doc });
  locks.apply();

  assert.equal(elements.cancelFetchButton.hidden, true);
  assert.equal(elements.downloadButton.hidden, false);
  assert.deepEqual(locks.effective({ fetching: false, saving: false, addRunning: false }), {
    fetching: false,
    saving: true,
    addRunning: false,
  });
});

test("the add claim is dropped once, when this page's own probe answers", () => {
  const elements = fakeElements();
  const locks = createBootLocks({ elements, doc: fakeDoc({ add: "resolving" }) });
  locks.apply();

  assert.equal(locks.releaseAdd(), true, "the first release hands back the claim");
  assert.equal(locks.releaseAdd(), false, "and there is only ever one claim to hand back");
  assert.deepEqual(locks.effective({ fetching: false, saving: false, addRunning: false }), {
    fetching: false,
    saving: false,
    addRunning: false,
  });
});

test("the save claim is dropped once, and independently of the add claim", () => {
  const locks = createBootLocks({ elements: fakeElements(), doc: fakeDoc({ add: "reading", save: "running" }) });

  assert.equal(locks.releaseSave(), true);
  assert.equal(locks.releaseSave(), false);
  // Releasing the save must not quietly release the fetch it was running beside.
  assert.equal(locks.effective({ fetching: false, saving: false, addRunning: false }).fetching, true);
  assert.equal(locks.releaseAdd(), true);
});

test("an unrecognised phase is treated as nothing running, not as a crash", () => {
  // The metas ship empty and are filled by string swap, so a malformed value is a real possibility.
  const facts = readBootJobFacts(fakeDoc({ add: "not-a-phase" }));
  assert.equal(facts.addRunning, true, "an unknown phase is still a job the page must not interrupt");
  assert.equal(facts.addFetching, false, "but it is not one we can promise is only measuring");
});
