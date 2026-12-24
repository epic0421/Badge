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
    onQueue: () => seen.push("queue"),
    onQueueCleared: () => seen.push("queue-cleared"),
    onDraft: () => seen.push("draft"),
    onFilename: () => seen.push("filename"),
  });
  const bus = fakeChannel.instances[0];
  assert.equal(bus.name, TAB_CHANNEL, "the channel is the one every tab of this origin shares");
  return { bridge, bus, seen };
}

test("a sibling's announcement reaches the callback", () => {
  const { bus, seen } = makeBridge();
  bus.emit({ type: "queue" });
  assert.deepEqual(seen, ["queue"]);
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

test("a sibling's clear reaches the clear callback, and is not a plain queue change", () => {
  // A clear has to be its own type because a sibling can't answer it the way it answers "the queue
  // changed". A tab following a profile read deliberately ignores a "come and look" — adopting the
  // stored queue would throw away a read in progress — and the snapshot it asked for a moment ago can
  // still land afterwards and put the cleared clips straight back. So the tab has to be *told*, and
  // told in a way it acts on rather than re-reads.
  const { bridge, bus, seen } = makeBridge();
  bridge.announceQueueCleared();
  assert.deepEqual(bus.posted, [{ type: "queue-cleared" }]);

  bus.emit({ type: "queue-cleared" });
  assert.deepEqual(seen, ["queue-cleared"], "a clear isn't a queue change, and vice versa");

  seen.length = 0;
  bridge.announceQueue();
  bus.emit({ type: "queue" });
  assert.deepEqual(seen, ["queue"], "and an ordinary queue change doesn't clear anything");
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
  bridge.announceQueue();
  assert.deepEqual(bus.posted, [], "a closed bridge says nothing, and doesn't throw");
});

test("announcing after the channel died quietly costs the announcement", () => {
  const { bridge, bus } = makeBridge();
  bus.postMessage = () => {
    throw new Error("channel torn down");
  };
  bridge.announceQueue();
});

test("a browser without BroadcastChannel still gets a working bridge object", () => {
  // A tab with no siblings is a normal case, not an error: it still talks to the server for itself.
  const bridge = createTabBridge({ broadcast: undefined, onQueue: () => assert.fail("never called") });
  bridge.announceQueue();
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
  assert.match(body, /adoptStoredQueue\(\);/);
  assert.match(body, /refreshJobWatches\(\);/);
  // The template is server-held now, so a tab that froze while a sibling changed it has to re-read it
  // too — and unlike the links box there's nothing to protect, so it adopts unconditionally.
  assert.match(body, /filenameSettings\.adopt\(\);/);
  // Attaching a second save watch to the batch this page is still following would draw two bars.
  assert.doesNotMatch(body, /resumeSave\(|resumeRunningJobs\(/);
});

test("a sibling's clear stops this tab drawing the jobs it was following", () => {
  // The other tab's clear emptied the grid this tab is writing into, so the only thing this tab can
  // do with the answers already on their way is refuse them — and it can't work that out by
  // re-reading, because the server's queue is legitimately empty either way.
  const bridge = /const tabBridge = createTabBridge\(\{[\s\S]*?\n\}\);/.exec(MAIN);
  assert.ok(bridge, "expected the bridge to be built here");
  assert.match(
    bridge[0],
    /onQueueCleared: \(\) => \{[\s\S]*?fetchFlow\.onQueueCleared\(\);[\s\S]*?emptyQueueInView\(\);/,
    "the tab stops drawing, then empties its own grid",
  );
  // Re-reading is the trap here: `adoptStoredQueue` declines to replace a grid a fetch owns, and a
  // tab mid-read is exactly the tab whose clips a clear removes. It kept showing them.
  assert.doesNotMatch(
    bridge[0],
    /onQueueCleared:[\s\S]*?adoptStoredQueue/,
    "a clear is applied, not re-read, or a fetching tab never lets it land",
  );
});

test("both halves of a clear empty the grid the same way", () => {
  // The tab that pressed the button and the tab that only heard about it have to end up identical, so
  // they share one helper rather than each emptying the grid in its own way.
  const helper = /function emptyQueueInView\(\) \{[\s\S]*?\n\}/.exec(MAIN);
  assert.ok(helper, "expected one shared helper for emptying this tab's queue");
  const body = helper[0];
  assert.match(body, /state\.clips = \[\];/);
  assert.match(body, /grid\.stopPending\(\);/, "an owed write would put the clips straight back");
  assert.match(body, /resolveProblem\("writes"\);/, "and the 'isn't saved yet' banner is now false");
  assert.match(body, /resetFilter\(\);/);
  assert.match(body, /resetPage\(\);/);
  assert.match(body, /render\(\);/);
  assert.doesNotMatch(body, /state\.done/, "the record of what was saved outlives the queue");

  const clear = /async function doClearQueue\(\) \{[\s\S]*?\n\}/.exec(MAIN);
  assert.ok(clear, "expected the clear handler");
  assert.match(clear[0], /emptyQueueInView\(\);/, "the tab that pressed the button uses it too");
  assert.ok(
    clear[0].indexOf("fetchFlow.onQueueCleared()") < clear[0].indexOf("emptyQueueInView()"),
    "the draw guard goes up before the grid is emptied",
  );
});

test("this tab's own clear tells its siblings, and stops its own jobs first", () => {
  // Order matters: the page must stop drawing before the grid is emptied, or a snapshot that lands
  // during the clear's own round trip is drawn into the queue that's on its way back.
  const clear = /async function doClearQueue\(\) \{[\s\S]*?\n\}/.exec(MAIN);
  assert.ok(clear, "expected the clear handler");
  const body = clear[0];
  assert.match(body, /fetchFlow\.onQueueCleared\(\);/, "the page stops following the jobs");
  assert.match(body, /await clearStoredQueue\(\);/, "then empties the server's grid");
  assert.ok(
    body.indexOf("fetchFlow.onQueueCleared()") < body.indexOf("await clearStoredQueue()"),
    "the guard goes up before the queue is emptied",
  );
  assert.match(body, /tabBridge\.announceQueueCleared\(\);/, "and the siblings are told it was a clear");
  assert.doesNotMatch(body, /tabBridge\.announceQueue\(\);/, "not the ordinary 'come and look'");
});

test("a refused clear puts the queue back rather than leaving the page empty", () => {
  // The grid is emptied in the page *before* the write, so the failure path owes the user their clips
  // back: without a re-read this tab shows an empty queue over a server that still holds everything,
  // and the next ordinary read restores them with nothing to explain why. "Clear done list" already
  // recovers this way; the queue has to as well.
  const clear = /async function doClearQueue\(\) \{[\s\S]*?\n\}/.exec(MAIN);
  assert.ok(clear, "expected the clear handler");
  const body = clear[0];
  assert.match(body, /await adoptStoredQueue\(\);/, "a refused clear re-reads the grid the server kept");
  assert.ok(
    body.indexOf('setStatus("Couldn\'t clear your queue') < body.indexOf("await adoptStoredQueue()"),
    "the user is told before the grid is redrawn under them",
  );
  // And only on the failure: adopting after a *successful* clear would race the sibling tabs' own
  // re-reads for a grid that is genuinely empty.
  const success = /if \(cleared\) \{[\s\S]*?\n  \}/.exec(body);
  assert.ok(success, "expected the success branch to be its own block");
  assert.doesNotMatch(success[0], /adoptStoredQueue/, "a clear that worked has nothing to restore");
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

test("Clear text empties the server's draft, and Add tidies it through the draft", () => {
  const clear = /function onClearTextClicked\(\) \{[\s\S]*?\n\}/.exec(MAIN);
  assert.ok(clear, "expected the clear handler");
  assert.match(clear[0], /draft\.setText\(""\);/);

  // Add to queue tidies the paste and writes the draft with it: the whitespace around it, and the
  // share cruft off each Medal link. It never removes a line, so a paste can still be re-fetched after
  // a filter or a partial download. The tidy has to go through the draft, or the box and the server's
  // copy disagree and a reload puts the cruft back.
  const tidy = /function tidyLinksBox\(\) \{[\s\S]*?\n\}/.exec(MAIN);
  assert.ok(tidy, "expected the tidy helper");
  assert.match(tidy[0], /normalizeLinks\(linksBox\.value\)/, "the links are tidied, not just the outside");
  assert.match(tidy[0], /draft\.setText\(text\)/, "the server's copy is tidied with the box");

  const add = /addButton\.onclick = \(\) => \{[\s\S]*?\n\};/.exec(MAIN);
  assert.ok(add, "expected the Add button's handler");
  assert.match(add[0], /tidyLinksBox\(\);[\s\S]*fetchFlow\.onFetchClicked\(\);/, "tidied before the links are read");

  const FETCH_FLOW = fs.readFileSync(path.join(PUBLIC_DIR, "js", "app", "fetch-flow.js"), "utf8");
  assert.doesNotMatch(FETCH_FLOW, /\bdraft\b/, "the fetch flow has no business touching the links box's text");
});
