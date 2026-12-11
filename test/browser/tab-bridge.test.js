import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { createTabBridge, TAB_CHANNEL } from "../../public/js/lib/tab-bridge.js";
import { PUBLIC_DIR } from "../../src/config.js";

// The bridge is the only thing that makes a change in one tab instant in the others, so what's pinned
// down here is that it can be shut (a tab that's going away shouldn't leave a message port alive in the
// browser) and that it survives a sibling that posts garbage.

/**
 * A BroadcastChannel stand-in that records what was posted and can be handed a message.
 *
 * Each call returns a fresh constructor whose instances land in `fakeChannel.instances`, so a test can
 * reach the channel the bridge actually opened rather than one it built itself.
 */
function fakeChannel() {
  const bus = {
    posted: [],
    closed: false,
    onmessage: null,
    postMessage(message) {
      if (bus.closed) throw new Error("postMessage on a closed channel");
      bus.posted.push(message);
    },
    close() {
      bus.closed = true;
    },
    /** Delivers a message as the browser would, through whatever handler is installed. */
    emit(data) {
      bus.onmessage?.({ data });
    },
  };
  // A plain function whose constructor returns `bus`, so the object the bridge installs `onmessage`
  // on is the same one the test holds.
  return function BroadcastChannelStub(name) {
    bus.name = name;
    fakeChannel.instances.push(bus);
    return bus;
  };
}
fakeChannel.instances = [];

function makeBridge() {
  fakeChannel.instances.length = 0;
  const seen = [];
  const bridge = createTabBridge({ broadcast: fakeChannel(), onCollection: () => seen.push("collection") });
  const bus = fakeChannel.instances[0];
  assert.equal(bus.name, TAB_CHANNEL, "the channel is the one every tab of this origin shares");
  return { bridge, bus, seen };
}

test("a sibling's announcement reaches the callback", () => {
  const { bus, seen } = makeBridge();
  bus.emit({ type: "collection" });
  assert.deepEqual(seen, ["collection"]);
});

test("anything else a sibling posts is ignored", () => {
  // The channel is same-origin, so this isn't a security boundary — but a message shape this tab
  // doesn't understand must not be read as "the grid changed", or a future message type would make
  // every tab re-read the server for no reason.
  const { bus, seen } = makeBridge();
  bus.emit({ type: "something-else" });
  bus.emit("a bare string");
  bus.emit(null);
  assert.deepEqual(seen, []);
});

test("closing stops announcements and is safe to repeat", () => {
  const { bridge, bus } = makeBridge();
  bridge.close();
  assert.equal(bus.closed, true);
  bridge.close();
  bridge.announceCollection();
  assert.deepEqual(bus.posted, [], "a closed bridge says nothing, and doesn't throw");
});

test("announcing after the channel died quietly costs the announcement", () => {
  const { bridge, bus } = makeBridge();
  bus.postMessage = () => {
    throw new Error("channel torn down");
  };
  bridge.announceCollection();
});

test("a browser without BroadcastChannel still gets a working bridge object", () => {
  // A tab with no siblings is a normal case, not an error: it still talks to the server for itself.
  const bridge = createTabBridge({ broadcast: undefined, onCollection: () => assert.fail("never called") });
  bridge.announceCollection();
  bridge.close();
});

// ---- Wiring in the page ----
//
// main.js can't be imported by node --test (it uses the `@shared/` import map and a real DOM), so the
// two things that are easy to undo by editing are checked against the source, the same way
// ./filename-boot.test.js checks index.html. Both were bugs: the bridge was never closed, and a tab
// restored from the back/forward cache kept showing a grid its siblings had long since changed.

const MAIN = fs.readFileSync(path.join(PUBLIC_DIR, "js", "main.js"), "utf8");

test("the page closes the bridge when it's really going away", () => {
  const pagehide = /addEventListener\(\s*"pagehide"[\s\S]*?\n\}\);/.exec(MAIN);
  assert.ok(pagehide, "expected a pagehide handler");
  const body = pagehide[0];
  assert.match(body, /if\s*\(\s*event\.persisted\s*\)\s*return;/, "a frozen page must not be torn down");
  // After the persisted guard, so a bfcache freeze leaves the channel open for the restore.
  assert.match(body, /tabBridge\.close\(\);/);
});

test("a page restored from the back/forward cache re-reads the server", () => {
  const pageshow = /addEventListener\(\s*"pageshow"[\s\S]*?\n\}\);/.exec(MAIN);
  assert.ok(pageshow, "expected a pageshow handler");
  const body = pageshow[0];
  assert.match(body, /if\s*\(\s*!\s*event\.persisted\s*\)\s*return;/, "an ordinary load already resumes");
  assert.match(body, /adoptStoredCollection\(\);/);
  assert.match(body, /refreshJobWatches\(\);/);
  // Attaching a second save watch to the batch this page is still following would draw two bars.
  assert.doesNotMatch(body, /resumeSave\(|resumeRunningJobs\(/);
});
