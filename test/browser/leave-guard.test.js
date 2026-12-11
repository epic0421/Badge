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

  // A size pass can be running underneath a save. The save is the longer job and the one the user is
  // waiting on, so it still outranks the pass that would actually be lost.
  assert.equal(needsLeaveWarning({ saving: true, fetching: true, sizing: true }), false);
});

test("a refresh mid-fetch is asked about", () => {
  // The metadata pass lives in this page's fetch() and dies with the tab. A link walk doesn't — it
  // runs on the server's clock — which is why the walk isn't folded into `fetching` at all.
  assert.equal(needsLeaveWarning({ fetching: true }), true);
  assert.equal(needsLeaveWarning({ fetching: true, sizing: true }), true);
});

test("a refresh that would abandon a size probe is asked about", () => {
  // Sizes aren't in Medal's API — each one is a CDN round trip the page pays for itself, and the
  // pump dies with the tab. A thousand clips is a thousand round trips to redo, so it's worth a click.
  assert.equal(needsLeaveWarning({ sizing: true }), true);
});

test("a grid full of clips is no longer a reason to ask", () => {
  // The collection is held on the server now, so a refresh brings it back. This used to prompt, when
  // the grid really did die with the tab; a prompt for a loss that can't happen is just a click.
  assert.equal(needsLeaveWarning({}), false);
  // Explicitly-false flags are the same as omitting them, so a caller can pass a whole state object.
  assert.equal(needsLeaveWarning({ fetching: false, saving: false, sizing: false }), false);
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
    sizing: () => true,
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
