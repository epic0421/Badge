import { test } from "node:test";
import assert from "node:assert/strict";

import { createCollectionSync, cardForClip, markSaved, mergeStoredCards } from "../../public/js/app/collection.js";
import { state } from "../../public/js/app/state.js";

// The write scheduler is the part of the collection code that can actually be wrong in a way you'd
// notice: send a membership change twice and a clip the user just deleted comes back, send them out
// of order and the same, drop one on the floor and a reload loses work the user can see.
//
// It's also the first piece that's importable without a page — it takes its collaborators (the tab
// bridge, the status line, whether a save owns the grid) as arguments, so a test can be the page.
//
// Mock timers stand in for the clock: the size debounce and its max-wait floor are both about *time*,
// and waiting four hundred milliseconds at a time would make the suite slow for no reason. `Date` is
// mocked alongside `setTimeout` because the max-wait compares `Date.now()` readings, and a real clock
// advancing past a fake one would make the floor never trip.

const clip = (over = {}) => ({
  link: "https://medal.tv/clip/1",
  url: "https://cdn/1.mp4",
  title: "Clip",
  game: "Game",
  username: "someone",
  thumbnail: "",
  date: null,
  sizeBytes: 1000,
  selected: true,
  ...over,
});

/** Stands in for `fetch`, recording every request the scheduler makes. */
function stubFetch({ respond = () => ({ ok: true, json: async () => ({ clips: [] }) }) } = {}) {
  const calls = [];
  const previous = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    const call = { url, method: options.method ?? "GET", keepalive: options.keepalive === true, body: options.body ? JSON.parse(options.body) : null };
    calls.push(call);
    return respond(call, calls.length);
  };
  return {
    calls,
    restore: () => {
      globalThis.fetch = previous;
    },
  };
}

/** Lets every promise the mocked timers just kicked off settle. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

function harness(clips = [], options = {}) {
  state.clips = clips;
  const announced = [];
  const statuses = [];
  const caps = [];
  let locked = false;
  const sync = createCollectionSync({
    announce: () => announced.push("collection"),
    setStatus: (text) => statuses.push(text),
    setCapNotice: (dropped) => caps.push(Number(dropped) || 0),
    isLocked: () => locked,
    ...options,
  });
  return {
    sync,
    announced,
    statuses,
    caps,
    lock: () => {
      locked = true;
    },
    unlock: () => {
      locked = false;
    },
  };
}

// ---- membership operations go out at once, in order ----

test("an add goes straight to the server", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const http = stubFetch();
  t.after(http.restore);
  const { sync } = harness([]);

  sync.addClips([clip()], "end");
  await settle();
  assert.equal(http.calls.length, 1, "a clip the user just pasted is worth a round trip immediately");
  assert.equal(http.calls[0].method, "POST");
  assert.equal(http.calls[0].body.op, "add");
  assert.equal(http.calls[0].body.at, "end");
  assert.deepEqual(http.calls[0].body.clips.map((c) => c.link), ["https://medal.tv/clip/1"]);
});

test("a profile's clips go on at the start", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const http = stubFetch();
  t.after(http.restore);
  const { sync } = harness([]);

  sync.addClips([clip()], "start");
  await settle();
  assert.equal(http.calls[0].body.at, "start");
});

test("adding nothing sends nothing", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const http = stubFetch();
  t.after(http.restore);
  const { sync } = harness([]);

  sync.addClips([], "end");
  t.mock.timers.tick(10_000);
  await settle();
  assert.deepEqual(http.calls, []);
});

test("a remove names the clip it took away", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const http = stubFetch();
  t.after(http.restore);
  const { sync } = harness([clip()]);

  sync.removeClip(clip({ link: "https://medal.tv/clips/gone" }));
  await settle();
  assert.equal(http.calls[0].body.op, "remove");
  assert.deepEqual(http.calls[0].body.links, ["https://medal.tv/clips/gone"]);
});

test("an add followed by a remove of the same clip reaches the server that way round", async (t) => {
  // The reason membership changes are a queue rather than "fire and forget": applied out of order,
  // the remove lands first (and does nothing) and the add lands second, leaving a clip on the
  // server's grid that the user deleted from theirs.
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const http = stubFetch({
    respond: (_call, nth) =>
      nth === 1
        ? new Promise((resolve) => {
            http.hold = () => resolve({ ok: true, json: async () => ({ clips: [] }) });
          })
        : { ok: true, json: async () => ({ clips: [] }) },
  });
  t.after(http.restore);
  const target = clip({ link: "https://medal.tv/clips/x" });
  const { sync } = harness([target]);

  sync.addClips([target], "end");
  await settle();
  sync.removeClip(target);
  await settle();
  assert.equal(http.calls.length, 1, "the second operation waits its turn behind the first");

  http.hold();
  await settle();
  assert.deepEqual(http.calls.map((call) => call.body.op), ["add", "remove"]);
});

test("nothing is sent while a save owns the grid", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const http = stubFetch();
  t.after(http.restore);
  const { sync, lock } = harness([clip()]);

  lock();
  sync.addClips([clip()], "end");
  sync.removeClip(clip());
  sync.persistSelection([clip()]);
  t.mock.timers.tick(10_000);
  await settle();
  assert.deepEqual(http.calls, [], "the tiles under a progress bar are the batch's work list, not the user's collection");
});

test("a refused write is reported, retried a bounded number of times, then left alone", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const http = stubFetch({ respond: () => ({ ok: false, status: 413, json: async () => ({}) }) });
  t.after(http.restore);
  const { sync, statuses } = harness([clip()]);

  sync.removeClip(clip());
  for (let round = 0; round < 12; round++) {
    t.mock.timers.tick(10_000);
    await settle();
  }

  assert.equal(http.calls.length, 3, "three attempts, then it stops — a server refusing the body keeps refusing it");
  assert.match(statuses[0], /HTTP 413/, "and the user is told, rather than losing the change in silence");
});

test("a refused write stops the queue rather than skipping ahead", async (t) => {
  // Applying the later operation while the earlier one is still owed would apply the page's changes
  // to the grid out of order, which is the failure this queue exists to prevent.
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const http = stubFetch({ respond: () => ({ ok: false, status: 500, json: async () => ({}) }) });
  t.after(http.restore);
  const { sync } = harness([clip()]);

  sync.addClips([clip({ link: "https://medal.tv/clips/first" })], "end");
  await settle();
  sync.removeClip(clip({ link: "https://medal.tv/clips/second" }));
  await settle();
  assert.equal(http.calls.length, 1, "the second operation isn't sent while the first is owed");

  for (let round = 0; round < 6; round++) {
    t.mock.timers.tick(1_000);
    await settle();
  }
  assert.deepEqual(
    http.calls.map((call) => call.body.op),
    ["add", "add", "add"],
    "and it's retried in order once the wait is up",
  );
});

test("a write that was refused is still owed, and heals when the server comes back", async (t) => {
  // Emptying the queue on giving up would throw away every change the user made during the outage:
  // a delete that never lands is a clip that comes back the next time they load the page. Retaining
  // it costs nothing — nothing is retried until the next write or the page goes away.
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  let down = true;
  const http = stubFetch({
    respond: () => (down ? { ok: false, status: 503, json: async () => ({}) } : { ok: true, json: async () => ({ clips: [] }) }),
  });
  t.after(http.restore);
  const { sync } = harness([clip()]);

  sync.removeClip(clip({ link: "https://medal.tv/clips/gone" }));
  for (let round = 0; round < 6; round++) {
    t.mock.timers.tick(1_000);
    await settle();
  }
  assert.equal(http.calls.length, 3, "three tries, then it leaves the server alone");

  down = false;
  sync.persistSelection([clip()]); // the next thing the user does
  await settle();
  assert.deepEqual(
    http.calls.slice(3).map((call) => call.body.op),
    ["remove", "select"],
    "the delete goes out first, then the change that woke it up",
  );
});

test("an unreachable server is reported differently from a refusing one", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const http = stubFetch({
    respond: () => {
      throw new TypeError("fetch failed");
    },
  });
  t.after(http.restore);
  const { sync, statuses } = harness([clip()]);

  sync.removeClip(clip());
  for (let round = 0; round < 6; round++) {
    t.mock.timers.tick(1_000);
    await settle();
  }
  assert.match(statuses[0], /Can't reach the server/);
});

test("a successful write tells the other tabs", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const http = stubFetch();
  t.after(http.restore);
  const { sync, announced } = harness([clip()]);

  sync.removeClip(clip());
  await settle();
  assert.deepEqual(announced, ["collection"]);
});

test("a write the server capped warns the user how many clips were lost", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const http = stubFetch({ respond: () => ({ ok: true, json: async () => ({ clips: [], dropped: 42 }) }) });
  t.after(http.restore);
  const { sync, caps } = harness([clip()]);

  sync.addClips([clip()], "end");
  await settle();

  assert.deepEqual(caps, [42], "the cap notice names the dropped count");
});

test("a cap warning only follows an add", async (t) => {
  // `dropped` is an add's field. A remove that somehow carried one must not tell the user they lost
  // clips they were deliberately deleting.
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const http = stubFetch({ respond: () => ({ ok: true, json: async () => ({ clips: [], dropped: 42 }) }) });
  t.after(http.restore);
  const { sync, caps, statuses } = harness([clip()]);

  sync.removeClip(clip());
  await settle();
  assert.deepEqual(caps, [], "a remove never touches the cap notice");
  assert.deepEqual(statuses, []);
});

// ---- ticks ----

test("a tick goes up on its own, naming only the clip it changed", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const http = stubFetch();
  t.after(http.restore);
  const target = clip({ link: "https://medal.tv/clip/9", selected: false });
  const { sync } = harness([clip(), target]);

  sync.persistSelection([target]);
  await settle();
  assert.equal(http.calls.length, 1, "a tick is a change to the grid like any other, so it goes at once");
  assert.equal(http.calls[0].body.op, "select");
  assert.deepEqual(http.calls[0].body.updates, [{ link: "https://medal.tv/clip/9", selected: false }]);
});

test("a tick of a clip the server doesn't have is simply not applied", async (t) => {
  // The old contract was a 404 that meant "push your whole grid" — the write this API exists to
  // remove. Now the operation names one clip, the server says it changed nothing, and there is
  // nothing for the page to resend.
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const http = stubFetch({ respond: () => ({ ok: true, json: async () => ({ clips: [] }) }) });
  t.after(http.restore);
  const { sync } = harness([clip()]);

  sync.persistSelection([clip({ link: "https://medal.tv/clips/ghost" })]);
  t.mock.timers.tick(10_000);
  await settle();
  assert.equal(http.calls.length, 1, "no second write chasing a grid the server never had");
});

// ---- sizes ----

test("a run of sizes is one report, not one per size", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const http = stubFetch();
  t.after(http.restore);
  const clips = Array.from({ length: 12 }, (_, i) => clip({ link: `https://medal.tv/clips/${i}` }));
  const { sync } = harness(clips);

  // A size pump drains a batch at a time; this is a dozen of them inside one quiet gap.
  for (const one of clips) sync.reportSizes([one]);
  t.mock.timers.tick(399);
  assert.equal(http.calls.length, 0, "nothing goes out before the debounce has run out");

  t.mock.timers.tick(1);
  await settle();
  assert.equal(http.calls.length, 1, "one report per quiet gap");
  assert.equal(http.calls[0].body.op, "sizes");
  assert.equal(http.calls[0].body.updates.length, 12);
});

test("a size that keeps arriving still gets written, rather than waiting for a gap", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const http = stubFetch();
  t.after(http.restore);
  const { sync } = harness([clip()]);

  // A link walk resolves a link every 300ms for a minute. A debounce alone would be reset every time
  // and persist nothing until the pass ended — so a reload would re-pay for every size so far.
  for (let step = 0; step < 20; step++) {
    t.mock.timers.tick(300);
    sync.reportSizes([clip({ link: `https://medal.tv/clips/${step}` })]);
    await settle();
  }
  assert.ok(
    http.calls.length >= 1,
    `a stream of sizes must be written as it goes, not only at the end (wrote ${http.calls.length})`,
  );
});

test("a clip with no size and no answer isn't reported at all", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const http = stubFetch();
  t.after(http.restore);
  const { sync } = harness([clip()]);

  sync.reportSizes([clip({ link: "https://medal.tv/clips/unknown", sizeBytes: 0, sizeProbed: false })]);
  t.mock.timers.tick(10_000);
  await settle();
  assert.deepEqual(http.calls, [], "an unknown size isn't a fact worth a round trip");
});

test("a probed size of zero is reported, because it is an answer", async (t) => {
  // "Asked the CDN, got nothing" is what stops the summary's "still counting" sign coming back on
  // every reload, so it's worth the byte it costs to store.
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const http = stubFetch();
  t.after(http.restore);
  const { sync } = harness([clip()]);

  sync.reportSizes([clip({ sizeBytes: 0, sizeProbed: true })]);
  t.mock.timers.tick(400);
  await settle();
  assert.deepEqual(http.calls[0].body.updates, [{ link: "https://medal.tv/clip/1", size: 0, probed: true }]);
});

test("a size that lands during a report is still sent afterwards", async (t) => {
  // The report is a snapshot: the request carries the sizes as they were when it left, and the reply
  // lands a round trip later. Clearing the pending set when the request is *built* and then having a
  // size arrive mid-flight means that size was never in the request — so it has to be owed again.
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const http = stubFetch({
    respond: (_call, nth) =>
      nth === 1
        ? new Promise((resolve) => {
            http.hold = () => resolve({ ok: true, json: async () => ({ clips: [] }) });
          })
        : { ok: true, json: async () => ({ clips: [] }) },
  });
  t.after(http.restore);
  const a = clip({ link: "https://medal.tv/clip/a", sizeBytes: 0 });
  const b = clip({ link: "https://medal.tv/clip/b", sizeBytes: 100 });
  const { sync } = harness([a, b]);

  sync.reportSizes([b]);
  t.mock.timers.tick(400); // fires the report; it's now in flight
  await settle();
  assert.equal(http.calls.length, 1, "the report is in flight");
  // A size lands for `a` while the report is still open — it was NOT in the request in flight.
  a.sizeBytes = 9_000_000;
  sync.reportSizes([a]);
  http.hold();
  await settle();

  const before = http.calls.length;
  await sync.flushOnLeave();
  const owed = http.calls.slice(before);
  assert.equal(owed.length, 1, "the mid-write size must still be owed to the server");
  assert.equal(owed[0].body.updates[0].size, 9_000_000, "and it goes up with the new value");
});

// ---- flush and stop ----

test("a pending write is forced out just before a save locks the grid", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const http = stubFetch();
  t.after(http.restore);
  const { sync, lock } = harness([clip()]);

  sync.reportSizes([clip()]);
  await sync.flushPending();
  assert.equal(http.calls.length, 1, "a tick made seconds before Download would otherwise never arrive");

  // And with nothing waiting, it stays out of the way.
  http.calls.length = 0;
  lock();
  await sync.flushPending();
  assert.deepEqual(http.calls, []);
});

test("a flush waits for a write already on the wire", async (t) => {
  // A save locks the grid the moment this resolves, so a flush that only *started* a drain would let
  // the batch start while an add was still in flight — and the server would then have no card to
  // stamp the "Downloaded" mark onto when the batch finished.
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const http = stubFetch({
    respond: (_call, nth) =>
      nth === 1
        ? new Promise((resolve) => {
            http.hold = () => resolve({ ok: true, json: async () => ({ clips: [] }) });
          })
        : { ok: true, json: async () => ({ clips: [] }) },
  });
  t.after(http.restore);
  const { sync } = harness([clip()]);

  sync.addClips([clip()], "end");
  await settle();
  sync.removeClip(clip());
  await settle();

  let done = false;
  const flushed = sync.flushPending().then(() => {
    done = true;
  });
  await settle();
  assert.equal(done, false, "the flush is still waiting on the write in flight");

  http.hold();
  await flushed;
  assert.deepEqual(http.calls.map((call) => call.body.op), ["add", "remove"], "and it went out in order");
});

test("stopping the queue cancels a write that hasn't gone out", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const http = stubFetch();
  t.after(http.restore);
  const { sync } = harness([clip()]);

  sync.reportSizes([clip()]);
  sync.stopPending();
  t.mock.timers.tick(10_000);
  await settle();
  assert.deepEqual(http.calls, [], "a clear must not be undone by a write that was still waiting");
});

test("stopping the queue also drops a queued membership operation", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const http = stubFetch({
    respond: () => new Promise((resolve) => { http.hold = () => resolve({ ok: true, json: async () => ({ clips: [] }) }); }),
  });
  t.after(http.restore);
  const { sync } = harness([clip()]);

  sync.addClips([clip()], "end"); // goes out at once, and is held open
  await settle();
  sync.addClips([clip({ link: "https://medal.tv/clips/two" })], "end"); // queued behind it
  sync.stopPending();
  http.hold();
  await settle();

  assert.equal(http.calls.length, 1, "the queued add never goes out, so a clear isn't resurrected by it");
});

// ---- leaving the page ----

test("the write a page makes as it goes away is asked to outlive it", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const http = stubFetch();
  t.after(http.restore);
  const { sync } = harness([clip()]);

  sync.reportSizes([clip()]);
  await sync.flushOnLeave();
  assert.equal(http.calls.length, 1);
  assert.equal(http.calls[0].keepalive, true, "without the flag the browser is free to drop the write outright");
});

test("a queued membership operation still goes out in order on the way away", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const http = stubFetch({
    respond: (_call, nth) =>
      nth === 1
        ? new Promise((resolve) => {
            http.hold = () => resolve({ ok: true, json: async () => ({ clips: [] }) });
          })
        : { ok: true, json: async () => ({ clips: [] }) },
  });
  t.after(http.restore);
  const target = clip({ link: "https://medal.tv/clips/x" });
  const { sync } = harness([target]);

  sync.addClips([target], "end");
  await settle();
  sync.removeClip(target);
  await settle();

  http.hold();
  await settle();
  http.calls.length = 0;
  await sync.flushOnLeave();
  assert.deepEqual(http.calls, [], "everything had already gone out, so the page leaves quietly");
});

test("a leave flush during an in-flight write resends it with the flag", async (t) => {
  // The operation a drain has on the wire went out *without* `keepalive`, so the browser is free to
  // drop it the moment the page starts unloading. Resending it is safe because every operation is
  // idempotent — an add dedupes, a remove of a gone clip is a no-op, a tick written twice is the
  // same grid — and not resending it is how a refresh lost the last click.
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const http = stubFetch({
    respond: (_call, nth) =>
      nth === 1
        ? new Promise((resolve) => {
            http.hold = () => resolve({ ok: true, json: async () => ({ clips: [] }) });
          })
        : { ok: true, json: async () => ({ clips: [] }) },
  });
  t.after(http.restore);
  const target = clip({ link: "https://medal.tv/clips/x" });
  const { sync } = harness([target]);

  sync.addClips([target], "end");
  await settle();
  sync.removeClip(target);
  await settle();
  assert.equal(http.calls.length, 1, "the first is on the wire, the second is queued");

  await sync.flushOnLeave();
  assert.deepEqual(
    http.calls.slice(1).map((call) => [call.body.op, call.keepalive]),
    [
      ["add", true],
      ["remove", true],
    ],
    "both go out asked to outlive the page, in order",
  );
  http.hold();
  await settle();
  assert.equal(http.calls.length, 3, "and the drain that was waiting finds nothing left to send");
});

test("nothing at all is sent on the way out when the server is already up to date", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const http = stubFetch();
  t.after(http.restore);
  const { sync } = harness([clip()]);

  await sync.flushOnLeave();
  assert.deepEqual(http.calls, []);
});

test("a leave-time write over the keepalive budget is sent without the flag", async (t) => {
  // The browser *fails* a keepalive request over its 64 KiB budget rather than downgrading it, so
  // asking unconditionally would turn a write that had a chance into one that had none.
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const http = stubFetch();
  t.after(http.restore);
  const { sync } = harness([clip()]);

  const huge = Array.from({ length: 4000 }, (_, i) => clip({ link: `https://medal.tv/clips/${i}`, sizeBytes: 1000 }));
  sync.reportSizes(huge);
  await sync.flushOnLeave();

  assert.equal(http.calls.length, 1);
  assert.equal(http.calls[0].keepalive, false, "a request that can't fit is a request that's guaranteed to be dropped");
});

// ---- markSaved ----

test("markSaved stamps the clips a batch wrote and returns the ones it changed", () => {
  const clips = [clip({ link: "https://medal.tv/clips/aaa" }), clip({ link: "https://medal.tv/clips/bbb" })];
  const changed = markSaved(clips, [
    { link: "https://medal.tv/clips/aaa", savedAs: "A.mp4", savedAt: "2026-01-01T00:00:00.000Z" },
    { link: "https://medal.tv/clips/ccc", savedAs: "C.mp4", savedAt: "2026-01-01T00:00:00.000Z" }, // not on the grid
  ]);

  assert.equal(clips[0].savedAs, "A.mp4");
  assert.equal(clips[0].savedAt, "2026-01-01T00:00:00.000Z");
  assert.equal(clips[1].savedAs, undefined, "a clip the batch didn't write is left alone");
  assert.deepEqual(changed, [clips[0]], "only the stamped clip counts as changed, and the unknown link is ignored");
});

test("markSaved matches a clip by id, not by the exact link spelling", () => {
  // The page and the batch can hold different spellings of the same clip's page — a locale prefix, a
  // /games/… path — and a saved clip must be recognised whichever arrived.
  const clips = [clip({ link: "https://medal.tv/games/minecraft/clips/aaa" })];
  const changed = markSaved(clips, [{ link: "https://medal.tv/clips/aaa", savedAs: "A.mp4", savedAt: "x" }]);
  assert.equal(clips[0].savedAs, "A.mp4");
  assert.equal(changed.length, 1);
});

test("markSaved is a no-op when nothing changed, so it doesn't force a write", () => {
  const clips = [clip({ link: "https://medal.tv/clips/aaa", savedAs: "A.mp4", savedAt: "x" })];
  const changed = markSaved(clips, [{ link: "https://medal.tv/clips/aaa", savedAs: "A.mp4", savedAt: "x" }]);
  assert.deepEqual(changed, []);
});

test("a saved clip's card carries savedAs and savedAt back to the server", () => {
  const card = cardForClip(clip({ savedAs: "A.mp4", savedAt: "2026-01-01T00:00:00.000Z" }));
  assert.equal(card.savedAs, "A.mp4");
  assert.equal(card.savedAt, "2026-01-01T00:00:00.000Z");
  // And an unsaved clip carries neither, so the two are distinguishable on the wire.
  const plain = cardForClip(clip());
  assert.equal("savedAs" in plain, false);
});

// ---- mergeStoredCards: painting the server's grid over the page's ----
//
// Adoption is what a reload, a second tab, and a tab that was open while a batch finished all go
// through, and the download mark is the field it gets wrong most easily. A batch that ends with every
// tab closed writes `savedAs` into the stored grid itself (see `stampSaved` in
// ../../../src/collection/store.js); the page only ever sees that mark by re-reading. So if the merge
// drops the mark, the clip the user just saved comes back looking unsaved — and the next "Download"
// offers it again.

const stored = (over = {}) => ({
  link: "https://medal.tv/clips/aaa",
  url: "https://cdn/aaa.mp4",
  title: "Clip",
  game: "Game",
  username: "someone",
  thumbnail: "",
  date: null,
  size: 1000,
  selected: true,
  ...over,
});

test("adopting the stored grid copies a download mark the page never had", () => {
  // The batch finished with this tab closed, so the server holds the mark and the page's clip doesn't.
  const page = [clip({ link: "https://medal.tv/clips/aaa" })];
  const merged = mergeStoredCards(page, [stored({ savedAs: "A.mp4", savedAt: "2026-12-11T01:00:00.000Z" })]);

  assert.equal(merged[0].savedAs, "A.mp4", "the clip shows as downloaded after the re-read");
  assert.equal(merged[0].savedAt, "2026-12-11T01:00:00.000Z");
});

test("a mark the server's card doesn't carry is kept from the page", () => {
  // The mirror image: a clip this page stamped from a batch it watched, against a stored card that
  // hasn't caught up yet. Re-adopting must not un-download it in front of the user.
  const page = [clip({ link: "https://medal.tv/clips/aaa", savedAs: "A.mp4", savedAt: "x" })];
  const merged = mergeStoredCards(page, [stored()]);

  assert.equal(merged[0].savedAs, "A.mp4");
  assert.equal(merged[0].savedAt, "x");
});

test("the server's mark wins over the page's, because the save is the authority", () => {
  // The server's name is the one that was actually written, `_2` de-dup suffix and all; the page's is
  // whatever an earlier batch saw. When the two disagree, the file on disk is the truth.
  const page = [clip({ link: "https://medal.tv/clips/aaa", savedAs: "A.mp4", savedAt: "old" })];
  const merged = mergeStoredCards(page, [stored({ savedAs: "A_2.mp4", savedAt: "new" })]);

  assert.equal(merged[0].savedAs, "A_2.mp4");
  assert.equal(merged[0].savedAt, "new");
});

test("a mark survives the merge across the two spellings of a clip link", () => {
  // The page holds the /games/… spelling; the stored card is the bare /clips/… one the save wrote.
  // Matching by clip id is what lets the mark land at all.
  const page = [clip({ link: "https://medal.tv/games/rl/clips/aaa" })];
  const merged = mergeStoredCards(page, [stored({ link: "https://medal.tv/clips/aaa", savedAs: "A.mp4", savedAt: "t" })]);

  assert.equal(merged[0].savedAs, "A.mp4");
  assert.equal(merged[0].link, "https://medal.tv/games/rl/clips/aaa", "and the clip keeps its own link");
});

test("adoption keeps the page's clip objects, so an in-flight probe still lands", () => {
  // The size pump and the link walk hold references to the clips they're working on. Replacing them
  // with look-alikes would leave a probe writing into an object nothing is rendering.
  const a = clip({ link: "https://medal.tv/clips/aaa" });
  const merged = mergeStoredCards([a], [stored({ size: 4000 })]);

  assert.equal(merged[0], a, "the same object, not a copy");
  assert.equal(a.sizeBytes, 4000, "and the server's fields were copied onto it");
});

test("membership and order follow the server, so a clip another tab removed stays gone", () => {
  const page = [
    clip({ link: "https://medal.tv/clips/aaa" }),
    clip({ link: "https://medal.tv/clips/removed" }),
  ];
  const merged = mergeStoredCards(page, [stored({ link: "https://medal.tv/clips/zzz" }), stored({ link: "https://medal.tv/clips/aaa" })]);

  assert.deepEqual(merged.map((c) => c.link), ["https://medal.tv/clips/zzz", "https://medal.tv/clips/aaa"]);
});

test("a link this page resolved and the server hasn't heard of is kept", () => {
  // A disguised clip's link costs a whole clip page to unlock. Re-paying for it because a sibling's
  // write landed a moment ago is the worse outcome.
  const page = [clip({ link: "https://medal.tv/clips/aaa", url: "https://cdn/resolved.mp4" })];
  const merged = mergeStoredCards(page, [stored({ url: "" })]);

  assert.equal(merged[0].url, "https://cdn/resolved.mp4");
});
