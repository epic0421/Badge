import { test } from "node:test";
import assert from "node:assert/strict";

import { installLeaveWarning, needsLeaveWarning } from "../../public/js/lib/leave-guard.js";

// The rule these pin down is a product decision, not an implementation detail, and it's easy to
// break by "tidying": a save must never prompt, because it runs on the server's clock and the next
// load re-attaches to it. A blanket "is anything running?" prompt would imply the opposite — that
// refreshing throws away a download that may have minutes left — which is exactly the wrong thing
// to imply about the one job that runs longest.

test("a refresh during a save is free, so nothing is asked", () => {
  assert.equal(needsLeaveWarning({ saving: true }), false);

  // A save always implies a non-empty collection — you need clips to save — so the collection
  // alone would make this prompt. It's the save that has to win.
  assert.equal(needsLeaveWarning({ saving: true, hasCollection: true }), false);

  // And a link pass can be running underneath a save. The save is the longer job and the one the
  // user is waiting on, so it still outranks the pass that would actually be lost.
  assert.equal(needsLeaveWarning({ saving: true, fetching: true, hasCollection: true }), false);
});

test("a refresh mid-fetch is asked about", () => {
  // The metadata pass and the link pass live in this page's fetch() and die with the tab.
  assert.equal(needsLeaveWarning({ fetching: true }), true);
  assert.equal(needsLeaveWarning({ fetching: true, hasCollection: true }), true);
});

test("a refresh that would empty the grid is asked about", () => {
  // Outside a save the collection isn't stored, so this is a real loss even with nothing running.
  // (Mid-save it *is* stored, and the save case above already waves the prompt through.)
  assert.equal(needsLeaveWarning({ hasCollection: true }), true);
});

test("an idle page with nothing in it lets the refresh through", () => {
  assert.equal(needsLeaveWarning({}), false);
  // Explicitly-false flags are the same as omitting them, so a caller can pass a whole state object.
  assert.equal(needsLeaveWarning({ fetching: false, saving: false, hasCollection: false }), false);
});

test("installLeaveWarning wires the browser's actual signal", () => {
  // A `beforeunload` listener that only calls preventDefault() does nothing in a real browser:
  // assigning `returnValue` is what the browser looks for, and its value is ignored so a page
  // can't spoof custom warning text. Both halves are asserted here because neither alone works.
  let saving = false;
  const seen = [];
  const target = { addEventListener: (name, handler) => seen.push({ name, handler }) };

  installLeaveWarning({
    fetching: () => false,
    saving: () => saving,
    hasCollection: () => true,
    target,
  });

  assert.deepEqual(seen.map((l) => l.name), ["beforeunload"], "one listener, on the right event");

  const fired = () => {
    const event = { prevented: false, returnValue: undefined };
    event.preventDefault = () => (event.prevented = true);
    seen[0].handler(event);
    return event;
  };

  const prompted = fired();
  assert.equal(prompted.prevented, true);
  assert.equal(prompted.returnValue, "");

  // And it re-reads the state every time, rather than whatever was true when it was installed.
  saving = true;
  const quiet = fired();
  assert.equal(quiet.prevented, false, "a save that started since installation must silence it");
  assert.equal(quiet.returnValue, undefined);
});
