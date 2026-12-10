import { test } from "node:test";
import assert from "node:assert/strict";

import { installJobHandoff } from "../../public/js/lib/tab-mirror.js";

// The rule these pin down: a save started in one tab is picked up by the tabs that were already
// open, and by nothing that's busy. The server already fans a batch out to every attached viewer,
// so the only thing to get right here is *when* a page goes looking for one.

/** A window stand-in that records one storage listener and can fire it. */
const fakeWindow = () => {
  let handler = null;
  return {
    addEventListener: (type, fn) => {
      if (type === "storage") handler = fn;
    },
    removeEventListener: (type) => {
      if (type === "storage") handler = null;
    },
    fire: (event) => handler?.(event),
    listening: () => handler !== null,
  };
};

/**
 * Wires up the handoff against a fake window. `idle` is a function so a test can change the page's
 * state between events, the way the real page's controllers come and go.
 */
const setup = ({ idle = () => true, onHandoff } = {}) => {
  const target = fakeWindow();
  const calls = [];
  const unsubscribe = installJobHandoff({
    target,
    key: "medal.collection",
    isIdle: idle,
    onHandoff: onHandoff ?? (async () => calls.push("look")),
  });
  return { target, calls, unsubscribe };
};

/** Lets the deferred handoff (and its settling) run. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

test("a write to the collection key wakes an idle tab", async () => {
  const { target, calls } = setup();
  target.fire({ key: "medal.collection" });
  await settle();
  assert.deepEqual(calls, ["look"]);
});

test("a write to some other key is ignored", async () => {
  // localStorage is shared with the filename settings and the scrape claim; neither announces a job.
  const { target, calls } = setup();
  for (const key of ["medal.filenameParts", "medal.ownedProfileJob", null]) {
    target.fire({ key });
    await settle();
  }
  assert.deepEqual(calls, []);
});

test("a busy tab stays out of it", async () => {
  // A page mid-fetch or mid-save owns the progress bar and the page lock. Bolting a second batch
  // onto it would have the two fight over both, so the answer is to do nothing.
  const { target, calls } = setup({ idle: () => false });
  target.fire({ key: "medal.collection" });
  await settle();
  assert.deepEqual(calls, []);
});

test("a tab that has since gone idle is woken", async () => {
  // `isIdle` is asked per event, not remembered from install time — a page that finished its own
  // job should still be able to adopt another tab's.
  let idle = false;
  const { target, calls } = setup({ idle: () => idle });

  target.fire({ key: "medal.collection" });
  await settle();
  assert.deepEqual(calls, [], "still busy");

  idle = true;
  target.fire({ key: "medal.collection" });
  await settle();
  assert.deepEqual(calls, ["look"], "idle now, so it looked");
});

test("two writes in quick succession only look once", async () => {
  // Without this, two writes landing while the first probe is in flight would attach twice to the
  // same batch: two streams, two progress bars, two closing messages.
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  const { target, calls } = setup({
    onHandoff: async () => {
      calls.push("look");
      await gate;
    },
  });

  target.fire({ key: "medal.collection" });
  target.fire({ key: "medal.collection" });
  target.fire({ key: "medal.collection" });
  await settle();
  assert.equal(calls.length, 1, "one probe while the first is in flight");

  release();
  await settle();
  target.fire({ key: "medal.collection" });
  await settle();
  assert.equal(calls.length, 2, "and it can look again once that one settles");
});

test("a failed look doesn't wedge the page", async () => {
  const { target, calls } = setup({
    onHandoff: async () => {
      calls.push("look");
      throw new Error("server went away");
    },
  });

  target.fire({ key: "medal.collection" });
  await settle();
  target.fire({ key: "medal.collection" });
  await settle();
  assert.equal(calls.length, 2, "the second write still gets a try");
});

test("unsubscribing stops the wake-ups", async () => {
  const { target, calls, unsubscribe } = setup();
  assert.equal(target.listening(), true, "the listener is attached on install");
  unsubscribe();
  assert.equal(target.listening(), false);
  target.fire({ key: "medal.collection" });
  await settle();
  assert.deepEqual(calls, []);
});
