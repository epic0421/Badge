import { test } from "node:test";
import assert from "node:assert/strict";

import { TAB_CHANNEL, createTabBridge } from "../../public/js/lib/tab-bridge.js";

// The rule these pin down: however many tabs a browser has, exactly one of them holds the server
// connection. That's not a nicety — Firefox caps a single origin at six persistent connections, so a
// browser holding one doorbell per tab spends its whole budget on doorbells and every ordinary request
// queues behind them.
//
// The election rule is "earliest boot time wins", which is stable without negotiation: a tab that
// starts later always has a later boot time, so a newcomer can never steal the role. What's left to
// get right is the interesting part — that two tabs holding an election at the same time reach the
// same answer, and that a leader dying doesn't leave the browser with nobody listening.

/**
 * A BroadcastChannel stand-in that actually delivers between bridges, plus the hands a test needs to
 * misbehave: impersonate a tab it didn't construct, or kill one outright.
 */
function makeBus() {
  /** name -> Set of live ports */
  const channels = new Map();
  const ports = [];
  /** Every delivered message, in order, so a test can count what a tab said. */
  const deliveries = [];

  class FakeChannel {
    constructor(name) {
      this.name = name;
      this.closed = false;
      this.onmessage = null;
      const set = channels.get(name) ?? new Set();
      set.add(this);
      channels.set(name, set);
      ports.push(this);
    }

    postMessage(message) {
      for (const peer of channels.get(this.name) ?? []) {
        if (peer === this || peer.closed) continue;
        deliveries.push(message);
        peer.onmessage?.({ data: structuredClone(message) });
      }
    }

    close() {
      this.closed = true;
      channels.get(this.name)?.delete(this);
    }
  }

  return {
    BroadcastChannel: FakeChannel,
    ports,
    deliveries,
    /** Delivers one message as if from a tab that isn't under test. */
    impersonate(message) {
      for (const port of channels.get(TAB_CHANNEL) ?? []) {
        if (port.closed) continue;
        deliveries.push(message);
        port.onmessage?.({ data: { ...message, from: message.from ?? "impostor" } });
      }
    },
    claimsTo: (port) =>
      deliveries.filter((message) => message.type === "claim" && message.to === port).length,
  };
}

/** A clock a test advances by hand, so no test in the suite waits 250ms for anything. */
function makeClock(start = 1_000_000) {
  let current = start;
  const timers = [];
  return {
    now: () => current,
    set(fn, ms, tag = null) {
      const timer = { fn, at: current + ms, cleared: false, tag };
      timers.push(timer);
      return timer;
    },
    clear(timer) {
      if (timer) timer.cleared = true;
    },
    /** Drops everything belonging to `tag`: a tab whose whole context is gone. */
    killTag(tag) {
      for (const timer of timers) if (timer.tag === tag) timer.cleared = true;
    },
    /** Runs every timer due within `ms`, in order, including ones they arm in turn. */
    advance(ms) {
      const until = current + ms;
      for (;;) {
        const due = timers.filter((t) => !t.cleared && t.at <= until).sort((a, b) => a.at - b.at)[0];
        if (!due) break;
        current = due.at;
        // A fired one-shot is retired, exactly as a real timer is. Without this, a timer whose
        // callback re-arms itself (the leader's heartbeat) is found due again on the next pass and
        // the loop never ends.
        due.cleared = true;
        due.fn();
      }
      current = until;
    },
    live: () => timers.filter((t) => !t.cleared).length,
  };
}

/**
 * A browser: a shared bus and clock, and `tab(boot)` to open a tab booted at `boot`.
 *
 * Boot time is the only thing that distinguishes tabs in these tests, because it's the only thing the
 * election looks at. `open` waits out the election window, because every bridge is a leader until it
 * closes — so a test that forgot to wait would pass for the wrong reason.
 */
function makeBrowser(options = {}) {
  const bus = makeBus();
  const clock = makeClock();
  const tabs = [];

  /** Opens a tab without waiting for its election to finish. */
  function tab(boot, extra = {}) {
    const tag = `tab${tabs.length}`;
    const bridge = createTabBridge({
      broadcast: bus.BroadcastChannel,
      now: () => boot,
      timer: { set: (fn, ms) => clock.set(fn, ms, tag), clear: clock.clear },
      claimWindowMs: 250,
      heartbeatMs: 4_000,
      leaderTimeoutMs: 12_000,
      ...options,
      ...extra,
    });
    tabs.push({ bridge, tag, port: bus.ports[bus.ports.length - 1], dead: false });
    return bridge;
  }

  return {
    bus,
    clock,
    tab,
    /** Opens a tab and lets the election finish. */
    open(boot, extra) {
      const bridge = tab(boot, extra);
      clock.advance(250);
      return bridge;
    },
    /**
     * Kills a tab the way a crash does: its channel stops, its timers stop, and it never says goodbye.
     * `bridge.close()` can't stand in for this — it announces the departure, which is the easy path.
     */
    kill(bridge) {
      const entry = tabs.find((t) => t.bridge === bridge);
      entry.dead = true;
      entry.port.close();
      clock.killTag(entry.tag);
    },
    /** How many living tabs believe they lead. The number these tests are really about. */
    leaderCount: () => tabs.filter((t) => !t.dead && t.bridge.isLeader()).length,
  };
}

/** An EventSource stand-in that records what was opened. */
function fakeEventSource() {
  const instances = [];
  function EventSourceImpl(url) {
    this.url = url;
    this.closed = false;
    instances.push(this);
  }
  EventSourceImpl.instances = instances;
  EventSourceImpl.prototype.close = function close() {
    this.closed = true;
  };
  return EventSourceImpl;
}

test("a lone tab leads, and only once the election window has closed", () => {
  const browser = makeBrowser();
  const bridge = browser.tab(1_000);

  // Not before: claiming early would mean two tabs each opening a connection and one then closing it,
  // which is the churn the window exists to avoid.
  assert.equal(bridge.isLeader(), false, "a tab doesn't claim the role before it has asked who's here");
  browser.clock.advance(250);
  assert.equal(bridge.isLeader(), true);
});

test("a browser with no BroadcastChannel leads outright", () => {
  // No channel means no way to find siblings, so the only safe answer is "I lead" — every tab holds its
  // own connection, which is the behaviour this module replaces rather than one it breaks.
  const bridge = createTabBridge({ broadcast: null });
  assert.equal(bridge.isLeader(), true);
});

test("the earliest tab leads and a newcomer follows", () => {
  const browser = makeBrowser();
  const first = browser.open(1_000);
  const second = browser.open(2_000);

  assert.equal(first.isLeader(), true);
  assert.equal(second.isLeader(), false, "a tab that started later never takes the role");
  assert.equal(browser.leaderCount(), 1);
});

test("a follower opens no connection at all", () => {
  const browser = makeBrowser();
  browser.open(1_000);
  const follower = browser.open(2_000);

  const EventSourceImpl = fakeEventSource();
  follower.statusTransport({ eventSource: EventSourceImpl }).connect(() => {});
  assert.equal(EventSourceImpl.instances.length, 0, "the whole point: many tabs, one socket");
});

test("the leader opens one connection, and its siblings are fed its frames", () => {
  const browser = makeBrowser();
  const leader = browser.open(1_000);
  const follower = browser.open(2_000);
  const EventSourceImpl = fakeEventSource();

  const leaderFrames = [];
  const followerFrames = [];
  leader.statusTransport({ eventSource: EventSourceImpl }).connect((payload) => leaderFrames.push(payload));
  follower.statusTransport().connect((payload) => followerFrames.push(payload));

  assert.equal(EventSourceImpl.instances.length, 1, "one socket for the whole browser");
  assert.equal(EventSourceImpl.instances[0].url, "/status");

  EventSourceImpl.instances[0].onmessage({ data: JSON.stringify({ running: true }) });
  assert.deepEqual(leaderFrames, [{ running: true }], "the leader hears its own frame");
  assert.deepEqual(followerFrames, [{ running: true }], "and the follower is fed it");

  // Junk on the wire is the server's problem to notice, not the bridge's to crash over.
  assert.doesNotThrow(() => EventSourceImpl.instances[0].onmessage({ data: "not json" }));
  assert.equal(leaderFrames.length, 1);
});

test("closing the leader hands the role to the next earliest survivor", () => {
  const browser = makeBrowser();
  const leader = browser.open(1_000);
  const middle = browser.open(2_000);
  const last = browser.open(3_000);

  leader.close();
  browser.clock.advance(250);

  assert.equal(middle.isLeader(), true, "the next earliest tab takes over");
  assert.equal(last.isLeader(), false);
  assert.equal(browser.leaderCount(), 1);
});

test("a follower closing costs nobody an election", () => {
  const browser = makeBrowser();
  const leader = browser.open(1_000);
  const follower = browser.open(2_000);

  follower.close();
  browser.clock.advance(250);
  assert.equal(leader.isLeader(), true, "the leader keeps leading, and keeps its socket");
});

test("a leader that dies without saying goodbye is replaced", () => {
  // A tab that crashes, or a process that's killed, never announces its departure. The heartbeat going
  // quiet is the only thing that notices, and the watchdog is the only thing that acts on it.
  const browser = makeBrowser();
  const leader = browser.open(1_000);
  const follower = browser.open(2_000);
  assert.equal(leader.isLeader(), true);

  // Kill the leader outright. `close()` on the bridge would post `leave`, which is the easy path the
  // other tests cover; here nothing is said at all, and the heartbeat going quiet is the only thing
  // that can notice.
  leader.statusTransport().connect(() => {});
  browser.kill(leader);

  // Silence. Three missed beats later the follower's watchdog fires and holds an election.
  browser.clock.advance(12_000);
  browser.clock.advance(250);
  assert.equal(follower.isLeader(), true, "a browser whose leader vanished still ends up with one");
  assert.equal(browser.leaderCount(), 1, "and it ends up with exactly one");
});

test("a leader keeps saying it's alive, and that keeps its siblings quiet", () => {
  const browser = makeBrowser();
  const leader = browser.open(1_000);
  const follower = browser.open(2_000);

  // The heartbeat is what keeps the follower's watchdog from firing, so the beat has to be visible.
  // A single beat isn't enough: a leader that announced itself once and then went quiet would pass a
  // test that only advanced one interval, and would get its siblings to take the socket anyway.
  const claimsTo = () => browser.bus.deliveries.filter((m) => m.type === "claim").length;

  const before = claimsTo();
  browser.clock.advance(4_000);
  assert.ok(claimsTo() > before, "the leader announced itself again");
  assert.equal(follower.isLeader(), false, "and the follower stayed a follower");

  browser.clock.advance(20_000);
  assert.equal(leader.isLeader(), true, "the role survives a long stretch of heartbeats");
  assert.equal(follower.isLeader(), false, "and no reshuffle happens while the leader is healthy");
  assert.equal(browser.leaderCount(), 1);
});

test("two tabs holding an election at the same moment agree on the winner", () => {
  // The window is what makes this safe: both tabs wait, both hear the other, and the same rule picks
  // the same tab in both. If they didn't agree, the browser would end up with two sockets — the exact
  // thing this module exists to prevent.
  const browser = makeBrowser();
  const a = browser.tab(5_000);
  const b = browser.tab(5_000);
  browser.clock.advance(250);

  assert.equal(browser.leaderCount(), 1, "exactly one of the two leads");
  void a;
  void b;
});

test("a tab that hears from a senior sibling stands down", () => {
  // Only reachable if clocks disagree or a tab came back from the back/forward cache with its old boot
  // time — but the cost of not handling it is two sockets, so it's handled.
  const browser = makeBrowser();
  const us = browser.open(5_000);
  assert.equal(us.isLeader(), true);

  browser.bus.impersonate({ type: "claim", from: "older", started: 1 });
  assert.equal(us.isLeader(), false);
});

test("a collection change reaches the other tabs, but not the tab that made it", () => {
  const browser = makeBrowser();
  const seen = [];
  const author = browser.open(1_000, { onCollection: () => seen.push("author") });
  const sibling = browser.open(2_000, { onCollection: () => seen.push("sibling") });

  author.announceCollection();
  assert.deepEqual(seen, ["sibling"], "a tab that wrote the grid doesn't need to be told to re-read it");

  sibling.announceCollection();
  assert.deepEqual(seen, ["sibling", "author"]);
});

test("a bridge with no channel still answers announceCollection", () => {
  // Nothing to announce to, but the call must not throw — main.js announces unconditionally.
  const bridge = createTabBridge({ broadcast: null });
  assert.doesNotThrow(() => bridge.announceCollection());
});

test("closing a bridge closes its channel and stops its timers", () => {
  const browser = makeBrowser();
  const leader = browser.open(1_000);
  leader.close();

  assert.equal(browser.clock.live(), 0, "no heartbeat or watchdog outlives the tab");
});
