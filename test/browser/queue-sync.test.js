import { test } from "node:test";
import assert from "node:assert/strict";

import { createQueueSync, cardForClip, mergeStoredLists, mergeSavedLists } from "../../public/js/app/queue.js";
import { state } from "../../public/js/app/state.js";

// The write scheduler is the part of the queue code that can actually be wrong in a way you'd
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
  const sync = createQueueSync({
    announce: () => announced.push("queue"),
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
  assert.deepEqual(http.calls, [], "the tiles under a progress bar are the batch's work list, not the user's queue");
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
  assert.deepEqual(announced, ["queue"]);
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

// ---- what a card does *not* carry ----

test("a card carries no save or failure marks, because the save owns them", () => {
  // The batch records which file it wrote and which clips it couldn't, as each one lands or fails —
  // it runs on the server's clock and can finish with every tab closed. A page that echoed the marks
  // back would be claiming a fact it only ever heard from the server, and could undo the real one.
  const card = cardForClip(clip({ savedAs: "A.mp4", savedAt: "2026-01-01T00:00:00.000Z", failed: true, failedMessage: "disk full" }));

  for (const field of ["savedAs", "savedAt", "failed", "failedAt", "failedMessage"]) {
    assert.equal(field in card, false, `${field} is not the page's to write`);
  }
});

// ---- "Download again" ----

test("downloading a done clip again adds it to the queue", async (t) => {
  // "Download again" is an `add`, not a move: the page asks the server to queue the clip again, and
  // the clip itself moves when the page re-reads the lists.
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const http = stubFetch();
  t.after(http.restore);
  const { sync } = harness([]);

  sync.downloadAgain(clip({ link: "https://medal.tv/clips/aaa" }));
  await settle();

  assert.equal(http.calls[0].body.op, "add");
  assert.equal(http.calls[0].body.at, "start", "it lands with the newest clips");
  assert.equal(http.calls[0].body.clips[0].link, "https://medal.tv/clips/aaa");
});

test("flushPending waits for a download-again, so the page can re-read after it", async (t) => {
  // "Download again" is followed by a re-read of both lists, and a flush that resolved before the
  // write landed would have the page paint the queue as it was a moment ago.
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  let release;
  const http = stubFetch({
    respond: () => new Promise((resolve) => {
      release = () => resolve({ ok: true, json: async () => ({ clips: [], done: [] }) });
    }),
  });
  t.after(http.restore);
  const { sync } = harness([]);

  sync.downloadAgain(clip({ link: "https://medal.tv/clips/aaa" }));
  let settled = false;
  const flushing = sync.flushPending().then(() => {
    settled = true;
  });

  await settle();
  assert.equal(settled, false, "the flush is still waiting on the request that's on the wire");

  release();
  await flushing;
  assert.equal(settled, true);
});

test("downloading a clip with no link sends nothing", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const http = stubFetch();
  t.after(http.restore);
  const { sync } = harness([]);

  sync.downloadAgain({});
  t.mock.timers.tick(10_000);
  await settle();
  assert.deepEqual(http.calls, []);
});

// ---- clearing the record ----

test("clearing the done list is one op, and resolves once the server has taken it", async (t) => {
  // The button is taken out for the length of the write and only comes back once the record is really
  // gone, so unlike a "Download again" this one hands back a promise the page can wait on.
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const http = stubFetch();
  t.after(http.restore);
  const { sync, announced } = harness([]);

  const done = await sync.clearDone();
  assert.equal(done, true);
  assert.equal(http.calls.length, 1, "one request, not one per saved clip");
  assert.equal(http.calls[0].body.op, "clearDone");
  assert.deepEqual(http.calls[0].body, { op: "clearDone" }, "it names no clips, so it carries nothing");
  assert.deepEqual(announced, ["queue"], "the other tabs are told, exactly as for any other op");
});

test("a clear of the record is refused while a save owns the grid", async (t) => {
  // A batch is moving clips into the record as it goes. Emptying it underneath would drop the ones
  // already written, and the scheduler already refuses every other membership write for that reason.
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const http = stubFetch();
  t.after(http.restore);
  const { sync, lock } = harness([]);
  lock();

  assert.equal(await sync.clearDone(), false);
  t.mock.timers.tick(10_000);
  await settle();
  assert.deepEqual(http.calls, []);
});

test("a clear the server refused is reported as not done", async (t) => {
  // The button has to come back rather than stay disabled over a record the server never emptied, so
  // the page needs `false` — and the retry-and-report behaviour is the scheduler's, unchanged.
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const http = stubFetch({ respond: () => ({ ok: false, status: 500 }) });
  t.after(http.restore);
  const { sync, statuses } = harness([]);

  assert.equal(await sync.clearDone(), false);
  for (let round = 0; round < 6; round++) {
    t.mock.timers.tick(1_000);
    await settle();
  }
  assert.ok(http.calls.length > 1, "the refused clear is retried like any other write");
  assert.ok(statuses.length > 0, "and the user is told once the retries run out");
});

test("a clear of the record waits behind an add that's already owed", async (t) => {
  // Order is the whole reason the scheduler exists: a clear that overtook an add would let the add
  // land in a record the user has just emptied.
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const http = stubFetch();
  t.after(http.restore);
  const { sync } = harness([]);

  sync.addClips([clip({ link: "https://medal.tv/clips/aaa" })], "start");
  await sync.clearDone();
  assert.deepEqual(http.calls.map((call) => call.body.op), ["add", "clearDone"]);
});

// ---- mergeStoredLists: painting the server's two lists over the page's ----
//
// Adoption is what a reload, a second tab, and a tab that was open while a batch finished all go
// through. The server decides which list a clip is on — a saved clip arrives in `done`, a failed one
// stays in `clips` carrying its failure — and the page's job is to move its own clip objects to match
// without throwing away the two things only the page knows: a link it unlocked at the cost of a whole
// clip page, and the object identity that an in-flight size probe is still holding.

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

test("a clip the server moved to the done list leaves the page's queue", () => {
  // The batch saved it, so the server answered with it in `done` and not in `clips`. If the merge kept
  // the page's copy on the queue, the next Download would fetch it a second time.
  const page = [clip({ link: "https://medal.tv/clips/aaa" })];
  const merged = mergeStoredLists(page, [], { clips: [], done: [stored({ savedAs: "A.mp4", savedAt: "2026-12-11T01:00:00.000Z" })] });

  assert.deepEqual(merged.clips, [], "the queue is empty");
  assert.equal(merged.done.length, 1);
  assert.equal(merged.done[0], page[0], "the page's own object, moved rather than replaced");
  assert.equal(merged.done[0].savedAs, "A.mp4", "and it carries the file the save actually wrote");
  assert.equal(merged.done[0].savedAt, "2026-12-11T01:00:00.000Z");
});

test("a clip pulled back from the done list lands on the queue", () => {
  // "Download again": the server moved it, and the page has to stop showing it as finished.
  const again = clip({ link: "https://medal.tv/clips/aaa", savedAs: "A.mp4", savedAt: "t" });
  const merged = mergeStoredLists([], [again], { clips: [stored()], done: [] });

  assert.equal(merged.clips.length, 1);
  assert.equal(merged.clips[0], again);
  assert.deepEqual(merged.done, []);
  assert.equal(again.savedAs, "", "the stale save mark is gone, so the card doesn't say Saved");
});

test("the server's failure mark reaches a clip the page thinks is untouched", () => {
  // A failed clip never left the queue, so the only way a second tab — or this tab after a reload —
  // learns the batch happened at all is the mark on the card.
  const page = [clip({ link: "https://medal.tv/clips/aaa" })];
  const merged = mergeStoredLists(page, [], {
    clips: [stored({ failed: true, failedAt: "t", failedMessage: "Medal wouldn't give me this one." })],
    done: [],
  });

  assert.equal(merged.clips[0].failed, true);
  assert.equal(merged.clips[0].failedMessage, "Medal wouldn't give me this one.");
});

test("marks the server's card doesn't carry are dropped, not carried across", () => {
  // The mirror image of the old rule. The server is the only authority on both marks, so a page that
  // remembered a save the server has since forgotten (a Clear, a remove) must forget it too — otherwise
  // a clip that's back on the queue still looks finished and the user can't tell what a Download will do.
  const page = [clip({ link: "https://medal.tv/clips/aaa", savedAs: "A.mp4", savedAt: "x", failed: true, failedMessage: "old" })];
  const merged = mergeStoredLists(page, [], { clips: [stored()], done: [] });

  assert.equal(merged.clips[0].savedAs, "");
  assert.equal(merged.clips[0].failed, false);
  assert.equal(merged.clips[0].failedMessage, "");
});

test("a clip is recognised across the two spellings of its link", () => {
  // The page holds the /games/… spelling; the server's card is the bare /clips/… one the save wrote.
  // Matching by clip id is what lets the clip be recognised as the same thing at all.
  const page = [clip({ link: "https://medal.tv/games/rl/clips/aaa" })];
  const merged = mergeStoredLists(page, [], { clips: [], done: [stored({ link: "https://medal.tv/clips/aaa", savedAs: "A.mp4", savedAt: "t" })] });

  assert.equal(merged.done[0], page[0]);
  assert.equal(page[0].link, "https://medal.tv/games/rl/clips/aaa", "and the clip keeps its own link");
});

test("adoption keeps the page's clip objects, so an in-flight probe still lands", () => {
  // The size pump and the link walk hold references to the clips they're working on. Replacing them
  // with look-alikes would leave a probe writing into an object nothing is rendering.
  const a = clip({ link: "https://medal.tv/clips/aaa" });
  const merged = mergeStoredLists([a], [], { clips: [stored({ size: 4000 })], done: [] });

  assert.equal(merged.clips[0], a, "the same object, not a copy");
  assert.equal(a.sizeBytes, 4000, "and the server's fields were copied onto it");
});

test("membership and order follow the server, per list", () => {
  // A clip another tab removed has to stay gone, and a clip another tab added has to show up — in the
  // list the server put it in, in the server's order.
  const page = [
    clip({ link: "https://medal.tv/clips/aaa" }),
    clip({ link: "https://medal.tv/clips/removed" }),
  ];
  const merged = mergeStoredLists(page, [], {
    clips: [stored({ link: "https://medal.tv/clips/zzz" }), stored({ link: "https://medal.tv/clips/aaa" })],
    done: [stored({ link: "https://medal.tv/clips/older", savedAs: "Older.mp4", savedAt: "t" })],
  });

  assert.deepEqual(merged.clips.map((c) => c.link), ["https://medal.tv/clips/zzz", "https://medal.tv/clips/aaa"]);
  assert.deepEqual(merged.done.map((c) => c.link), ["https://medal.tv/clips/older"]);
});

test("a link this page resolved and the server hasn't heard of is kept", () => {
  // A disguised clip's link costs a whole clip page to unlock. Re-paying for it because a sibling's
  // write landed a moment ago is the worse outcome.
  const page = [clip({ link: "https://medal.tv/clips/aaa", url: "https://cdn/resolved.mp4" })];
  const merged = mergeStoredLists(page, [], { clips: [stored({ url: "" })], done: [] });

  assert.equal(merged.clips[0].url, "https://cdn/resolved.mp4");
});

test("a stored reply with no done list is an empty done list, not a failure", () => {
  // An older server answers with `clips` alone. Refusing to draw a queue the server just handed over
  // would be worse than a done list that looks empty until the next reload.
  const merged = mergeStoredLists([], [], { clips: [stored()] });

  assert.equal(merged.clips.length, 1);
  assert.deepEqual(merged.done, []);
});

test("two record rows of one clip stay two rows, on two objects", () => {
  // The same clip can save, be asked for again, and save again — so the server answers with two cards
  // that share a link. Matching by `doneId` is what keeps them from collapsing onto one page object.
  const first = clip({ link: "https://medal.tv/clips/aaa", savedAs: "A.mp4", savedAt: "t1", doneId: "row-1" });
  const second = clip({ link: "https://medal.tv/clips/aaa", savedAs: "A_2.mp4", savedAt: "t2", doneId: "row-2" });
  const merged = mergeStoredLists([], [first, second], {
    clips: [],
    done: [
      stored({ savedAs: "A.mp4", savedAt: "t1", doneId: "row-1" }),
      stored({ savedAs: "A_2.mp4", savedAt: "t2", doneId: "row-2" }),
    ],
  });

  assert.equal(merged.done.length, 2);
  assert.equal(merged.done[0], first, "the first row kept its object");
  assert.equal(merged.done[1], second, "and the second kept its own, not a copy of the first");
});

test("a clip on the queue and in the record at once keeps two objects", () => {
  // Asked for again after saving, the clip is in both lists. The queue card takes the queued object and
  // the record card takes the record object — neither is pulled sideways into the other list.
  const queued = clip({ link: "https://medal.tv/clips/aaa" });
  const row = clip({ link: "https://medal.tv/clips/aaa", savedAs: "A.mp4", savedAt: "t", doneId: "row-1" });
  const merged = mergeStoredLists([queued], [row], {
    clips: [stored()],
    done: [stored({ savedAs: "A.mp4", savedAt: "t", doneId: "row-1" })],
  });

  assert.equal(merged.clips.length, 1);
  assert.equal(merged.clips[0], queued, "the queue kept the queued object");
  assert.equal(queued.savedAs, "", "…and it isn't wearing the save's name");
  assert.equal(merged.done.length, 1);
  assert.equal(merged.done[0], row, "the record kept the record object");
  assert.equal(row.savedAs, "A.mp4");
});

// ---- mergeSavedLists: the mid-batch move ----
//
// While a batch runs, the queue on screen is the batch's own work list and the progress bar is
// counting it, so the full merge above can't be used: it would replace that list with the server's
// queue. This is the narrow version — move the clips the server has written, and touch nothing else.

test("a clip the server saved mid-batch leaves the queue and joins the record", () => {
  const first = clip({ link: "https://medal.tv/clips/aaa" });
  const second = clip({ link: "https://medal.tv/clips/bbb" });
  const merged = mergeSavedLists([first, second], [], [stored({ link: "https://medal.tv/clips/aaa", savedAs: "A.mp4", savedAt: "t1" })]);

  assert.deepEqual(merged.clips, [second], "only the saved clip left the queue, and the order is untouched");
  assert.equal(merged.done.length, 1);
  assert.equal(merged.done[0], first, "the page's own object, moved rather than replaced");
  assert.equal(first.savedAs, "A.mp4");
  assert.equal(first.savedAt, "t1");
});

test("a mid-batch move clears a failure mark the server has since overwritten", () => {
  // The first batch couldn't write it, the second one could. `markSaved` clears the mark server-side,
  // and a card that says both "Failed" and "Done" tells the user two things that can't both be true.
  const retried = clip({ link: "https://medal.tv/clips/aaa", failed: true, failedAt: "t0", failedMessage: "CDN responded 403" });
  const merged = mergeSavedLists([retried], [], [stored({ link: "https://medal.tv/clips/aaa", savedAs: "A.mp4", savedAt: "t1" })]);

  assert.deepEqual(merged.clips, []);
  assert.equal(retried.failed, false);
  assert.equal(retried.failedMessage, "");
  assert.equal(merged.done[0].savedAs, "A.mp4");
});

test("a mid-batch merge leaves the queue's own clips and the record's order alone", () => {
  const earlier = clip({ link: "https://medal.tv/clips/zzz", savedAs: "Z.mp4", savedAt: "t0" });
  const justSaved = clip({ link: "https://medal.tv/clips/aaa" });
  const untouched = clip({ link: "https://medal.tv/clips/bbb" });
  const merged = mergeSavedLists([justSaved, untouched], [earlier], [
    stored({ link: "https://medal.tv/clips/zzz", savedAs: "Z.mp4", savedAt: "t0" }),
    stored({ link: "https://medal.tv/clips/aaa", savedAs: "A.mp4", savedAt: "t1" }),
  ]);

  assert.deepEqual(merged.clips, [untouched]);
  // The server's order, oldest first — the renderer is the thing that reverses it for display.
  assert.deepEqual(merged.done.map((c) => c.link), ["https://medal.tv/clips/zzz", "https://medal.tv/clips/aaa"]);
  assert.equal(merged.done[0], earlier, "a clip already on the record keeps its object");
});

test("a saved clip the page has never heard of is added to the record", () => {
  // A second tab's batch, or a clip the user removed from the queue mid-batch: the server has the card
  // and the page doesn't, and the file is on disk either way.
  const merged = mergeSavedLists([], [], [stored({ link: "https://medal.tv/clips/ccc", savedAs: "C.mp4", savedAt: "t" })]);

  assert.equal(merged.done.length, 1);
  assert.equal(merged.done[0].link, "https://medal.tv/clips/ccc");
  assert.equal(merged.done[0].savedAs, "C.mp4");
});

test("a mid-batch merge never puts a clip back on the queue", () => {
  // The full merge would do exactly that, and mid-batch the queue is the batch's work list.
  const merged = mergeSavedLists([], [], [stored({ link: "https://medal.tv/clips/aaa" })]);

  assert.deepEqual(merged.clips, []);
});

test("a clip already in the record that saves again mid-batch grows a second row", () => {
  // The clip had a row from an earlier save, was asked for again, and this batch wrote it a second
  // time. The server answers with two cards for the one clip; the page keeps both rows rather than
  // collapsing them onto the object it already had.
  const earlier = clip({ link: "https://medal.tv/clips/aaa", savedAs: "A.mp4", savedAt: "t0", doneId: "row-1" });
  const justSaved = clip({ link: "https://medal.tv/clips/aaa" });
  const merged = mergeSavedLists([justSaved], [earlier], [
    stored({ link: "https://medal.tv/clips/aaa", savedAs: "A.mp4", savedAt: "t0", doneId: "row-1" }),
    stored({ link: "https://medal.tv/clips/aaa", savedAs: "A_2.mp4", savedAt: "t1", doneId: "row-2" }),
  ]);

  assert.deepEqual(merged.clips, [], "the clip that was queueing left the queue");
  assert.equal(merged.done.length, 2, "the old row stayed and a new one joined");
  assert.equal(merged.done[0], earlier, "the earlier row kept its object");
  assert.equal(merged.done[1], justSaved, "the just-saved clip became the new row");
  assert.equal(justSaved.savedAs, "A_2.mp4");
});
