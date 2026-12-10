import { test } from "node:test";
import assert from "node:assert/strict";

import { watchServerStatus } from "../../public/js/lib/status-watch.js";

// The rule these pin down: a save started elsewhere reaches this page, and this page only acts on
// it when acting is safe. The first half is the server's job; what lives here is the second half —
// a page mid-save or mid-fetch owns the progress bar and the page lock, so attaching a second batch
// underneath it would have the two fight over both.
//
// The second rule these hold is subtler: a bell that arrives while the page is busy must not be
// dropped. The server rings once per change, so a page that was busy at that instant would hear
// nothing more about that batch until it *ended* — which is the exact hole the channel exists to
// close. So a refused bell is retried, and the retry is bounded, because a batch that has since
// come and gone must not leave a page probing forever.

/** An EventSource stand-in: one instance at a time, and a bell a test can ring. */
function fakeEventSource() {
  const instances = [];

  function EventSourceImpl(url) {
    this.url = url;
    this.closed = false;
    instances.push(this);
  }
  EventSourceImpl.instances = instances;
  EventSourceImpl.latest = () => instances.at(-1);
  /** Delivers one `data:` frame, as the browser would. */
  EventSourceImpl.ring = (payload) => {
    const source = EventSourceImpl.latest();
    source.onmessage?.({ data: typeof payload === "string" ? payload : JSON.stringify(payload) });
  };

  EventSourceImpl.prototype.close = function close() {
    this.closed = true;
  };

  return EventSourceImpl;
}

/**
 * The retry loop uses the real `setInterval`, which a test can't wait sixty seconds on — so the
 * retry tests install a fake clock on globalThis for their duration and drive it by hand.
 */
async function withClock(body) {
  const timers = [];
  const real = { set: globalThis.setInterval, clear: globalThis.clearInterval };
  globalThis.setInterval = (fn, ms) => {
    const timer = { fn, ms, cleared: false };
    timers.push(timer);
    return timer;
  };
  globalThis.clearInterval = (timer) => {
    if (timer && typeof timer === "object") timer.cleared = true;
  };
  const tick = () => timers.filter((t) => !t.cleared).forEach((t) => t.fn());
  const live = () => timers.filter((t) => !t.cleared).length;
  try {
    await body({ tick, live });
  } finally {
    globalThis.setInterval = real.set;
    globalThis.clearInterval = real.clear;
  }
}

const open = () => ({ running: true });

test("a bell while the page is idle sends it to look", async () => {
  const eventSource = fakeEventSource();
  const calls = [];
  watchServerStatus({ isIdle: () => true, onLook: () => calls.push("look"), eventSource });

  eventSource.ring(open());
  await Promise.resolve();
  assert.deepEqual(calls, ["look"]);
});

test("a bell naming no save is not a reason to go looking", async () => {
  const eventSource = fakeEventSource();
  const calls = [];
  watchServerStatus({ isIdle: () => true, onLook: () => calls.push("look"), eventSource });

  eventSource.ring({ running: false });
  await Promise.resolve();
  assert.deepEqual(calls, [], "nothing is running, so there's nothing to attach to");
});

test("a bell while the page is busy is held, not dropped", async () => {
  await withClock(async (clock) => {
    const eventSource = fakeEventSource();
    let idle = false;
    const calls = [];
    watchServerStatus({
      isIdle: () => idle,
      onLook: () => calls.push("look"),
      eventSource,
      retryIntervalMs: 2_000,
      maxRetries: 5,
    });

    eventSource.ring(open());
    await Promise.resolve();
    assert.deepEqual(calls, [], "a page that owns the progress bar must not attach a second batch");
    assert.equal(clock.live(), 1, "the bell is kept alive by a retry, not thrown away");

    idle = true;
    clock.tick();
    await Promise.resolve();
    assert.deepEqual(calls, ["look"], "as soon as the page is free it goes and looks");
    assert.equal(clock.live(), 0, "the retry stops once it has been answered");
  });
});

test("a held bell gives up rather than probing forever", async () => {
  await withClock(async (clock) => {
    const eventSource = fakeEventSource();
    const calls = [];
    watchServerStatus({
      isIdle: () => false,
      onLook: () => calls.push("look"),
      eventSource,
      retryIntervalMs: 2_000,
      maxRetries: 2,
    });

    eventSource.ring(open());
    for (let i = 0; i < 6; i += 1) clock.tick();
    await Promise.resolve();

    assert.deepEqual(calls, []);
    assert.equal(clock.live(), 0, "a batch that came and went must not leave a page polling");
  });
});

test("a bell naming no save cancels a retry that's still waiting", async () => {
  await withClock(async (clock) => {
    const eventSource = fakeEventSource();
    watchServerStatus({ isIdle: () => false, onLook: () => {}, eventSource, maxRetries: 9 });

    eventSource.ring(open());
    assert.equal(clock.live(), 1);

    eventSource.ring({ running: false });
    assert.equal(clock.live(), 0, "the batch it was waiting for is over");
  });
});

test("a probe that throws leaves the listener alive for the next bell", async () => {
  const eventSource = fakeEventSource();
  const calls = [];
  watchServerStatus({
    isIdle: () => true,
    onLook: () => {
      calls.push("look");
      throw new Error("server went away mid-request");
    },
    eventSource,
  });

  eventSource.ring(open());
  await assert.doesNotReject(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  eventSource.ring(open());
  await Promise.resolve();
  assert.equal(calls.length, 2, "the first failure must not poison the watch");
});

test("junk in a frame is ignored", async () => {
  const eventSource = fakeEventSource();
  const calls = [];
  watchServerStatus({ isIdle: () => true, onLook: () => calls.push("look"), eventSource });

  eventSource.ring("not json");
  eventSource.ring("");
  await Promise.resolve();
  assert.deepEqual(calls, []);
});

test("the watch opens exactly one connection, and closing it closes that", () => {
  const eventSource = fakeEventSource();
  const stop = watchServerStatus({ eventSource });

  assert.equal(eventSource.instances.length, 1);
  assert.equal(eventSource.latest().url, "/status");

  stop();
  assert.equal(eventSource.latest().closed, true);
});

test("a page with no EventSource at all just doesn't watch", () => {
  const stop = watchServerStatus({ eventSource: undefined });
  assert.equal(typeof stop, "function");
  stop();
});
