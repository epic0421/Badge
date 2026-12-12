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
  const bridge = createTabBridge({
    broadcast: fakeChannel(),
    onCollection: () => seen.push("collection"),
    onDraft: () => seen.push("draft"),
    onFilename: () => seen.push("filename"),
  });
  const bus = fakeChannel.instances[0];
  assert.equal(bus.name, TAB_CHANNEL, "the channel is the one every tab of this origin shares");
  return { bridge, bus, seen };
}

test("a sibling's announcement reaches the callback", () => {
  const { bus, seen } = makeBridge();
  bus.emit({ type: "collection" });
  assert.deepEqual(seen, ["collection"]);
});

test("a sibling's draft change reaches the draft callback", () => {
  // The links box is server-held now, so a second tab only learns the text changed when this says so —
  // and it has to be a message of its own, because the two are adopted by different code and a queue
  // change says nothing about the box.
  const { bridge, bus, seen } = makeBridge();
  bridge.announceDraft();
  assert.deepEqual(bus.posted, [{ type: "draft" }]);

  bus.emit({ type: "draft" });
  assert.deepEqual(seen, ["draft"], "a queue change isn't a draft change, and vice versa");
});

test("a sibling's filename change reaches the filename callback", () => {
  // The filename template is server-held too, and it has to be its own message type: the three are
  // adopted by three different pieces of code, and a tab that heard "something changed" would have to
  // ask which.
  const { bridge, bus, seen } = makeBridge();
  bridge.announceFilename();
  assert.deepEqual(bus.posted, [{ type: "filename" }]);

  bus.emit({ type: "filename" });
  assert.deepEqual(seen, ["filename"], "a queue change isn't a template change, and vice versa");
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
  // The template is server-held now, so a tab that froze while a sibling changed it has to re-read it
  // too — and unlike the links box there's nothing to protect, so it adopts unconditionally.
  assert.match(body, /filenameSettings\.adopt\(\);/);
  // Attaching a second save watch to the batch this page is still following would draw two bars.
  assert.doesNotMatch(body, /resumeSave\(|resumeRunningJobs\(/);
});

// ---- the filename template ----

test("a sibling's filename change is adopted, not merged", () => {
  const bridge = /const tabBridge = createTabBridge\(\{[\s\S]*?\n\}\);/.exec(MAIN);
  assert.ok(bridge, "expected the bridge to be built here");
  assert.match(
    bridge[0],
    /onFilename: \(\) => void filenameSettings\.adopt\(\)/,
    "the tab asks the server, it doesn't apply the change itself",
  );
});

test("the template is read from the server before the page renders", () => {
  // A panel that paints the defaults and is then quietly repainted with the server's settings is a
  // panel the user may have already dragged — so the read is awaited, in boot, like the draft's.
  const boot = /async function boot\(\) \{[\s\S]*?\n\}/.exec(MAIN);
  assert.ok(boot, "expected the boot sequence");
  const body = boot[0];
  assert.match(body, /await loadFilenameSettings\(\);/);
  assert.ok(
    body.indexOf("await loadFilenameSettings()") < body.indexOf("render();"),
    "the settings land before the page is drawn, not a frame after",
  );
});

test("the old localStorage copy is migrated once, and only onto an empty server", () => {
  const load = /async function loadFilenameSettings\(\) \{[\s\S]*?\n\}/.exec(MAIN);
  assert.ok(load, "expected the settings boot helper");
  const body = load[0];
  assert.match(body, /await filenameSettings\.adopt\(\);[\s\S]*await filenameSettings\.migrate\(/, "the read answers the migration's question, so it comes first");
  assert.match(body, /localStorage\.getItem\(LEGACY_STORAGE_KEY\)/);
  assert.match(body, /localStorage\.removeItem\(LEGACY_STORAGE_KEY\)/);

  // The key itself is named once, in the sync module, so a second reader of it can't creep back in.
  const SYNC = fs.readFileSync(path.join(PUBLIC_DIR, "js", "app", "filename-settings.js"), "utf8");
  assert.match(SYNC, /export const LEGACY_STORAGE_KEY = "medal\.filenameParts"/);
  assert.doesNotMatch(MAIN, /medal\.filenameParts/);
});

// ---- the links box's draft ----

test("a sibling's draft change is adopted, not merged", () => {
  const bridge = /const tabBridge = createTabBridge\(\{[\s\S]*?\n\}\);/.exec(MAIN);
  assert.ok(bridge, "expected the bridge to be built here");
  assert.match(bridge[0], /onDraft: \(\) => draft\.adopt\(\)/, "the tab asks the server, it doesn't apply the change itself");
});

test("the draft is read before the Fetch button is enabled", () => {
  // A box that paints itself a frame after the page has decided it's empty is a Fetch button that's
  // disabled over text the user can see. One order, and it's the one where the button is never wrong.
  const boot = /async function boot\(\) \{[\s\S]*?\n\}/.exec(MAIN);
  assert.ok(boot, "expected the boot sequence");
  const body = boot[0];
  assert.match(body, /await draft\.adopt\(\);/, "awaited, not fired and forgotten");
  assert.ok(
    body.indexOf("await draft.adopt()") < body.indexOf("syncFetchButton()"),
    "the box is filled before the button is asked whether it's empty",
  );
});

test("typing in the box is remembered on the server", () => {
  const input = /linksBox\.addEventListener\(\s*"input"[\s\S]*?\n\}\);/.exec(MAIN);
  assert.ok(input, "expected the box's input handler");
  assert.match(input[0], /draft\.typed\(\);/);
});

test("the last edit is sent as the page goes away", () => {
  const pagehide = /addEventListener\(\s*"pagehide"[\s\S]*?\n\}\);/.exec(MAIN);
  assert.match(pagehide[0], /draft\.flushOnLeave\(\);/, "the debounce hasn't fired yet, and a reload is what a draft exists to survive");
});

test("Clear text empties the server's draft, Fetch doesn't", () => {
  // Fetch leaves the box alone on purpose, so a paste can be re-fetched after a filter or a partial
  // download; the one button that touches the draft is the one whose whole job is emptying it.
  const clear = /function onClearTextClicked\(\) \{[\s\S]*?\n\}/.exec(MAIN);
  assert.ok(clear, "expected the clear handler");
  assert.match(clear[0], /draft\.setText\(""\);/);

  const FETCH_FLOW = fs.readFileSync(path.join(PUBLIC_DIR, "js", "app", "fetch-flow.js"), "utf8");
  assert.doesNotMatch(FETCH_FLOW, /\bdraft\b/, "the fetch flow has no business touching the links box's text");
});
