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
// close. So a refused bell is retried, and the retry is bounded, because a batch that has since come
// and gone must not leave a page probing forever.
//
// The connection is a `transport` rather than an EventSource, because which tab in the browser holds
// the socket is a decision made elsewhere (lib/tab-bridge.js). These tests therefore don't care how a
// bell got here — which is the property that makes the watch correct for a leader and a follower alike.

/** A transport stand-in: one connection at a time, and a bell a test can ring. */
function fakeTransport() {
  const connections = [];
  const listeners = [];

  return {
    connections,
    connect(onFrame) {
      const connection = { onFrame, closed: false };
      connections.push(connection);
      return { close: () => (connection.closed = true) };
    },
    onLeadership(listener) {
      listeners.push(listener);
    },
    /** The live connection — the one most recently opened and not yet closed. */
    latest: () => connections.at(-1),
    /** Delivers one frame, as the leader's relay or the server's own line would. */
    ring: (payload) => {
      const connection = connections.at(-1);
      connection?.onFrame(payload);
    },
    /** Says "your role just changed", which is what makes a promoted tab open a connection. */
    promote: () => listeners.forEach((listener) => listener()),
  };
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
  const transport = fakeTransport();
  const calls = [];
  watchServerStatus({ transport, isIdle: () => true, onLook: () => calls.push("look") });

  transport.ring(open());
  await Promise.resolve();
  assert.deepEqual(calls, ["look"]);
});

test("a bell naming no save is not a reason to go looking", async () => {
  const transport = fakeTransport();
  const calls = [];
  watchServerStatus({ transport, isIdle: () => true, onLook: () => calls.push("look") });

  transport.ring({ running: false });
  await Promise.resolve();
  assert.deepEqual(calls, [], "nothing is running, so there's nothing to attach to");
});

test("a bell while the page is busy is held, not dropped", async () => {
  await withClock(async (clock) => {
    const transport = fakeTransport();
    let idle = false;
    const calls = [];
    watchServerStatus({
      transport,
      isIdle: () => idle,
      onLook: () => calls.push("look"),
      retryIntervalMs: 2_000,
      maxRetries: 5,
    });

    transport.ring(open());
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
    const transport = fakeTransport();
    const calls = [];
    watchServerStatus({
      transport,
      isIdle: () => false,
      onLook: () => calls.push("look"),
      retryIntervalMs: 2_000,
      maxRetries: 2,
    });

    transport.ring(open());
    for (let i = 0; i < 6; i += 1) clock.tick();
    await Promise.resolve();

    assert.deepEqual(calls, []);
    assert.equal(clock.live(), 0, "a batch that came and went must not leave a page polling");
  });
});

test("a bell naming no save cancels a retry that's still waiting", async () => {
  await withClock(async (clock) => {
    const transport = fakeTransport();
    watchServerStatus({ transport, isIdle: () => false, onLook: () => {}, maxRetries: 9 });

    transport.ring(open());
    assert.equal(clock.live(), 1);

    transport.ring({ running: false });
    assert.equal(clock.live(), 0, "the batch it was waiting for is over");
  });
});

test("a probe that throws leaves the listener alive for the next bell", async () => {
  const transport = fakeTransport();
  const calls = [];
  watchServerStatus({
    transport,
    isIdle: () => true,
    onLook: () => {
      calls.push("look");
      throw new Error("server went away mid-request");
    },
  });

  transport.ring(open());
  await assert.doesNotReject(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  transport.ring(open());
  await Promise.resolve();
  assert.equal(calls.length, 2, "the first failure must not poison the watch");
});

test("a frame with nothing in it is ignored", async () => {
  const transport = fakeTransport();
  const calls = [];
  watchServerStatus({ transport, isIdle: () => true, onLook: () => calls.push("look") });

  transport.ring(undefined);
  transport.ring(null);
  await Promise.resolve();
  assert.deepEqual(calls, []);
});

test("the watch opens exactly one connection, and stopping it closes that", () => {
  const transport = fakeTransport();
  const stop = watchServerStatus({ transport });

  assert.equal(transport.connections.length, 1);
  stop();
  assert.equal(transport.latest().closed, true);
});

test("a tab promoted to leader opens the connection it wasn't holding", () => {
  // The whole reason the transport exposes `onLeadership`. A watch that started as a follower opened
  // nothing; when the leader closed, this tab inherited the role — and nothing but this callback tells
  // it that it now has to hold the socket. Miss it and the browser is left with no doorbell at all.
  const transport = fakeTransport();
  watchServerStatus({ transport, isIdle: () => true, onLook: () => {} });

  assert.equal(transport.connections.length, 1);
  transport.promote();
  assert.equal(transport.connections.length, 2, "the new leader opened its own connection");
  assert.equal(transport.connections[0].closed, true, "and closed the one it no longer needs");
});

test("a stopped watch ignores a leadership change", () => {
  // A page that's going away must not open a connection on the way out — under Docker that's a socket
  // the container holds until the process exits.
  const transport = fakeTransport();
  const stop = watchServerStatus({ transport });
  stop();

  transport.promote();
  assert.equal(transport.connections.length, 1, "nothing was opened after the watch stopped");
});
