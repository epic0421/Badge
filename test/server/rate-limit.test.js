import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import net from "node:net";

import { createTokenBucket, createRateLimiter, clientKey } from "../../src/http/rate-limit.js";

// A token bucket, and the limiter the server wraps around it.
//
// Time is injected rather than slept through: a test that waits for a refill is slow, and one that
// waits *just long enough* is flaky. `clock()` below is a stopwatch the test advances by hand, so a
// refill can be asserted to the millisecond.

/** A clock the test drives. `at` reads it, `advance` moves it. */
function fakeClock(start = 0) {
  let now = start;
  return {
    at: () => now,
    advance(ms) {
      now += ms;
      return now;
    },
  };
}

// ---- the bucket ----

test("a fresh bucket holds its whole capacity", () => {
  const clock = fakeClock();
  const bucket = createTokenBucket({ capacity: 5, refillPerSecond: 1, now: clock.at });

  for (let i = 0; i < 5; i += 1) {
    const decision = bucket.take("a");
    assert.equal(decision.allowed, true, `request ${i + 1} of a full bucket is allowed`);
  }
  assert.equal(bucket.take("a").allowed, false, "the sixth is not");
});

test("a full bucket refuses and says how long to wait", () => {
  const clock = fakeClock();
  const bucket = createTokenBucket({ capacity: 2, refillPerSecond: 1, now: clock.at });

  assert.equal(bucket.take("a").allowed, true);
  assert.equal(bucket.take("a").allowed, true);

  const refused = bucket.take("a");
  assert.equal(refused.allowed, false);
  assert.equal(refused.remaining, 0);
  // One token at one per second is a whole second away, and the answer must be a whole number of
  // milliseconds a caller can hand straight to a timer.
  assert.equal(refused.retryAfterMs, 1000);
  assert.ok(Number.isInteger(refused.retryAfterMs), "retryAfterMs is a usable timer value");
});

test("the bucket refills at the configured rate", () => {
  const clock = fakeClock();
  const bucket = createTokenBucket({ capacity: 2, refillPerSecond: 1, now: clock.at });

  bucket.take("a");
  bucket.take("a");
  assert.equal(bucket.take("a").allowed, false);

  // Half a token is not a request.
  clock.advance(500);
  assert.equal(bucket.take("a").allowed, false, "half a token buys nothing");

  // A whole one is.
  clock.advance(500);
  assert.equal(bucket.take("a").allowed, true, "a whole token buys one request");
});

test("refills accumulate, so a long idle period buys several requests", () => {
  const clock = fakeClock();
  const bucket = createTokenBucket({ capacity: 3, refillPerSecond: 1, now: clock.at });

  bucket.take("a");
  bucket.take("a");
  bucket.take("a");
  assert.equal(bucket.take("a").allowed, false);

  clock.advance(2000); // two tokens back
  assert.equal(bucket.take("a").allowed, true);
  assert.equal(bucket.take("a").allowed, true);
  assert.equal(bucket.take("a").allowed, false, "and no more than two came back");
});

test("a bucket never overfills past its capacity", () => {
  const clock = fakeClock();
  const bucket = createTokenBucket({ capacity: 3, refillPerSecond: 1, now: clock.at });

  bucket.take("a");
  clock.advance(60_000); // a minute of idle would be 60 tokens at 1/s
  assert.equal(bucket.peek("a"), 3, "the refill is capped at capacity, not banked without limit");

  for (let i = 0; i < 3; i += 1) assert.equal(bucket.take("a").allowed, true);
  assert.equal(bucket.take("a").allowed, false, "so a long idle period buys a burst of capacity, nothing more");
});

test("a refused request spends nothing", () => {
  // The point of not consuming on a refusal: a client that is turned away must not be pushed further
  // behind by being turned away, or hammering the server makes the hammerer's own wait longer.
  const clock = fakeClock();
  const bucket = createTokenBucket({ capacity: 1, refillPerSecond: 1, now: clock.at });

  assert.equal(bucket.take("a").allowed, true);
  for (let i = 0; i < 20; i += 1) assert.equal(bucket.take("a").allowed, false);

  clock.advance(1000);
  assert.equal(bucket.take("a").allowed, true, "one second after the *last allowed* request, not after the last refusal");
});

test("a client that hammers is served at the sustained rate, never faster", () => {
  // The property the whole limiter rests on. A client that asks every 100ms for ten seconds, against a
  // bucket of 5 at 1/s, gets its burst of five and then exactly one a second — so the worst case over
  // ten seconds is 15 requests, not 100. An implementation that let a hammerer bank the idle time
  // between refusals as a burst would let this through.
  const clock = fakeClock();
  const bucket = createTokenBucket({ capacity: 5, refillPerSecond: 1, now: clock.at });

  let allowed = 0;
  for (let step = 0; step < 100; step += 1) {
    if (bucket.take("a").allowed) allowed += 1;
    clock.advance(100);
  }

  // Five up front, then one each at 1.4s, 2.4s … 9.4s.
  assert.equal(allowed, 14, "a burst of the capacity, then the sustained rate and nothing more");
});

test("one client's bucket does not spend another's", () => {
  const clock = fakeClock();
  const bucket = createTokenBucket({ capacity: 1, refillPerSecond: 1, now: clock.at });

  assert.equal(bucket.take("a").allowed, true);
  assert.equal(bucket.take("a").allowed, false);
  assert.equal(bucket.take("b").allowed, true, "a different client is untouched");
});

test("reset gives a client its whole bucket back", () => {
  const clock = fakeClock();
  const bucket = createTokenBucket({ capacity: 2, refillPerSecond: 1, now: clock.at });

  bucket.take("a");
  bucket.take("a");
  assert.equal(bucket.take("a").allowed, false);

  assert.equal(bucket.reset("a"), true, "reset reports whether there was anything to forget");
  assert.equal(bucket.reset("a"), false, "and false the second time");

  assert.equal(bucket.take("a").allowed, true);
  assert.equal(bucket.take("a").allowed, true);
  assert.equal(bucket.take("a").allowed, false, "back to a full bucket, not a partially refilled one");
});

test("resetAll empties every client's bucket", () => {
  const clock = fakeClock();
  const bucket = createTokenBucket({ capacity: 1, refillPerSecond: 1, now: clock.at });

  bucket.take("a");
  bucket.take("b");
  assert.equal(bucket.take("a").allowed, false);
  assert.equal(bucket.take("b").allowed, false);

  bucket.resetAll();
  assert.equal(bucket.take("a").allowed, true);
  assert.equal(bucket.take("b").allowed, true);
});

test("idle buckets are forgotten, so the map can't grow without bound", async () => {
  // The server is keyed by client address and runs for months. Without a sweep, every address that ever
  // connected is remembered forever.
  const clock = fakeClock();
  // capacity 1 at 1/s, so a bucket that's been idle for 1s has refilled and is worth forgetting.
  const bucket = createTokenBucket({ capacity: 1, refillPerSecond: 1, now: clock.at });

  for (let i = 0; i < 50; i += 1) bucket.take(`10.0.0.${i}`);
  assert.equal(bucket.take("10.0.0.0").allowed, false, "spent, and remembered");

  clock.advance(1000);
  for (let i = 0; i < 50; i += 1) bucket.take(`192.168.0.${i}`);

  // The first set has been idle past a full refill, so the sweep that the second set triggered dropped
  // it — which means those addresses start full again rather than being throttled from a stale bucket.
  assert.equal(bucket.take("10.0.0.0").allowed, true, "an address idle past a full refill starts fresh");
});

test("a bucket rejects nonsense settings", () => {
  assert.throws(() => createTokenBucket({ capacity: 0, refillPerSecond: 1 }), TypeError);
  assert.throws(() => createTokenBucket({ capacity: -5, refillPerSecond: 1 }), TypeError);
  assert.throws(() => createTokenBucket({ capacity: 10, refillPerSecond: 0 }), TypeError);
  assert.throws(() => createTokenBucket({ capacity: 0.5, refillPerSecond: 1 }), TypeError);
  assert.throws(() => createTokenBucket({ capacity: 1.5, refillPerSecond: 1 }), TypeError);
});

// ---- the limiter the server uses ----

test("a disabled limiter allows everything and records nothing", () => {
  const limiter = createRateLimiter({ capacity: 1, refillPerSecond: 1, disabled: true });
  assert.equal(limiter.enabled, false);

  for (let i = 0; i < 1000; i += 1) {
    assert.equal(limiter.check("a").allowed, true, `request ${i + 1} of a disabled limiter`);
  }
  // Turning it off is not the same as setting a huge ceiling: nothing is remembered at all.
  assert.equal(limiter.peek("a"), 1, "peek reports the capacity, because nothing was ever spent");
  assert.equal(limiter.reset("a"), false, "there was no bucket to forget");
  limiter.resetAll(); // must not throw
});

test("an enabled limiter refuses at the capacity and recovers on the refill", () => {
  const clock = fakeClock();
  const limiter = createRateLimiter({ capacity: 3, refillPerSecond: 2, now: clock.at });
  assert.equal(limiter.enabled, true);

  for (let i = 0; i < 3; i += 1) assert.equal(limiter.check("a").allowed, true);
  const refused = limiter.check("a");
  assert.equal(refused.allowed, false);
  // Two tokens a second means the next one is half a second away.
  assert.equal(refused.retryAfterMs, 500);

  clock.advance(500);
  assert.equal(limiter.check("a").allowed, true);
});

test("the limiter reports the tokens left, for a header the page can back off from", () => {
  const clock = fakeClock();
  const limiter = createRateLimiter({ capacity: 3, refillPerSecond: 1, now: clock.at });

  assert.equal(limiter.check("a").remaining, 2);
  assert.equal(limiter.check("a").remaining, 1);
  assert.equal(limiter.check("a").remaining, 0);
  assert.equal(limiter.check("a").remaining, 0, "a refusal reports the same, and spends nothing");
});

test("resetting the limiter through the server un-throttles a client", async () => {
  // The hook exists because "I throttled something by accident" is a real thing to do to a local server,
  // and waiting out a refill to find out whether the server is broken is a bad way to answer it.
  const clock = fakeClock();
  const limiter = createRateLimiter({ capacity: 1, refillPerSecond: 1, now: clock.at });

  limiter.check("127.0.0.1");
  assert.equal(limiter.check("127.0.0.1").allowed, false);
  limiter.reset("127.0.0.1");
  assert.equal(limiter.check("127.0.0.1").allowed, true);
});

// ---- the client key ----

test("the client key is the socket address, not a header", () => {
  // `X-Forwarded-For` is the tempting choice and the wrong one: a client can send a different value per
  // request and never fill a bucket, or send someone else's and throttle them instead.
  const request = { headers: { "x-forwarded-for": "203.0.113.9" }, socket: { remoteAddress: "127.0.0.1" } };
  assert.equal(clientKey(request), "127.0.0.1");

  assert.equal(clientKey({ headers: {}, socket: {} }), "unknown", "a request with no address still keys to one bucket");
});

// ---- the limiter in the real server ----

/**
 * Runs the real `server.js` with a deliberately tiny ceiling, so the limit is reached by a handful of
 * requests rather than by a thousand.
 */
async function startServer({ rate, burst }) {
  const port = await freePort();
  const child = spawn(process.execPath, ["server.js"], {
    cwd: new URL("../../", import.meta.url).pathname,
    stdio: "ignore",
    env: {
      ...process.env,
      PORT: String(port),
      HOST: "127.0.0.1",
      LOG_LEVEL: "error",
      RATE_LIMIT_PER_SECOND: String(rate),
      RATE_LIMIT_BURST: String(burst),
    },
  });

  const origin = `http://127.0.0.1:${port}`;
  const exited = new Promise((_, reject) => child.once("exit", (code) => reject(new Error(`server exited (${code})`))));
  await Promise.race([
    (async () => {
      for (let i = 0; i < 200; i += 1) {
        // `/healthz` is exempt from the limiter, so it's the safe thing to poll while waiting for the bind.
        try {
          if ((await fetch(`${origin}/healthz`)).ok) return;
        } catch {
          /* not bound yet */
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      throw new Error("server never came up");
    })(),
    exited,
  ]);

  const call = async (path) => {
    const response = await fetch(`${origin}${path}`, { headers: { host: `127.0.0.1:${port}` } });
    const text = await response.text();
    return { status: response.status, headers: response.headers, text };
  };

  const close = () =>
    new Promise((resolve) => {
      child.once("exit", resolve);
      child.kill("SIGTERM");
    });

  return { port, origin, call, close };
}

async function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      probe.close(() => resolve(address && typeof address === "object" ? address.port : 0));
    });
  });
}

test("the server answers 429 once a client spends its burst", async () => {
  const server = await startServer({ rate: 1, burst: 3 });
  try {
    const statuses = [];
    for (let i = 0; i < 5; i += 1) statuses.push((await server.call("/queue")).status);

    assert.deepEqual(statuses, [200, 200, 200, 429, 429], "three allowed by the burst, then refused");

    const refused = await server.call("/queue");
    assert.equal(refused.headers.get("retry-after"), "1", "a client can be told when to come back");
    assert.match(refused.text, /Too many requests/);
    assert.equal(refused.headers.get("x-ratelimit-remaining"), "0");
  } finally {
    await server.close();
  }
});

test("the server recovers on the refill", async () => {
  const server = await startServer({ rate: 4, burst: 2 });
  try {
    assert.equal((await server.call("/queue")).status, 200);
    assert.equal((await server.call("/queue")).status, 200);
    assert.equal((await server.call("/queue")).status, 429, "burst spent");

    // 4/s means a token back every 250ms; wait a little past two of them.
    await new Promise((resolve) => setTimeout(resolve, 600));
    assert.equal((await server.call("/queue")).status, 200, "and the client is served again");
  } finally {
    await server.close();
  }
});

test("the liveness probe is never throttled", async () => {
  // A healthcheck that gets a 429 restarts a container that is working perfectly, so the probe is
  // exempt from the limiter as well as from the Host and cross-site gates.
  const server = await startServer({ rate: 1, burst: 1 });
  try {
    assert.equal((await server.call("/queue")).status, 200, "the burst goes to a real request");
    assert.equal((await server.call("/queue")).status, 429, "and is spent");

    for (let i = 0; i < 30; i += 1) {
      assert.equal((await server.call("/healthz")).status, 200, "the probe keeps answering");
    }
  } finally {
    await server.close();
  }
});

test("a query string does not bypass the liveness rate-limit exemption", async () => {
  const server = await startServer({ rate: 1, burst: 1 });
  try {
    assert.equal((await server.call("/queue")).status, 200, "the burst goes to a real request");
    assert.equal((await server.call("/queue")).status, 429, "and is spent");
    assert.equal((await server.call("/healthz?verbose=1")).status, 429, "a query string is not exempt");
    assert.equal((await server.call("/healthz")).status, 200, "the exact probe remains exempt");
  } finally {
    await server.close();
  }
});

test("RATE_LIMIT_PER_SECOND=0 turns the server's limiter off", async () => {
  const server = await startServer({ rate: 0, burst: 1 });
  try {
    for (let i = 0; i < 60; i += 1) {
      assert.equal((await server.call("/queue")).status, 200, `request ${i + 1} with the limiter off`);
    }
  } finally {
    await server.close();
  }
});
