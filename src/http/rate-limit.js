// @ts-check
// A token bucket, so a page that loops can't take the server with it.
//
// Why this exists: Badge has no login and no per-user identity, so the only thing standing between a
// runaway client and a server that can't answer is a ceiling on how fast anyone may ask. The realistic
// failure isn't an attacker — it's the page's own poll loop. `resumeRunningJobs` re-attaches on load,
// a tab that fails to notice its job ended polls forever, and a second tab doubles it. Multiply that by
// a few dozen tabs and a loop that should have been invisible becomes the only thing the server does.
//
// A token bucket rather than a fixed window: a window lets a client spend its whole allowance in the
// first second and then again the moment it rolls over, so the worst burst is twice the limit. A bucket
// refills continuously, so the allowance is genuinely "N a minute, smoothed", and a page that polls
// once a second never notices it's there. The bucket also permits a burst up to its capacity, which is
// what lets a normal page load (roughly 40 requests at once) through untouched.
//
// In memory and per process, which is the right scope here: one container, one process, and the thing
// being bounded is that process's own sockets. It is deliberately not shared or persisted — a restart
// refills every bucket, and a limiter that survived restarts would let a page that was throttled
// yesterday be throttled before it had done anything today.

/**
 * @typedef {object} RateLimitDecision
 * @property {boolean} allowed Whether this request may proceed.
 * @property {number} retryAfterMs How long until a token is available; 0 when allowed.
 * @property {number} remaining Tokens left after this decision, for a header the page can back off from.
 */

/**
 * A refill clock, injectable so the tests can move time without waiting for it.
 *
 * @typedef {(now?: number) => number} Clock
 */

/**
 * A token bucket per client.
 *
 * `capacity` is the burst the bucket can hand out at once — a full minute's allowance is what makes a
 * page load invisible to it. `refillPerSecond` is the sustained rate. They're separate so a caller can
 * allow a burst without raising the sustained rate, which is exactly the distinction a page load needs.
 *
 * `now` is a clock in milliseconds. It defaults to the real one and is handed in by the tests, which
 * is the only reason it exists: a test that sleeps to watch a bucket refill is a slow, flaky test.
 *
 * @param {{ capacity: number, refillPerSecond: number, now?: () => number }} options
 */
export function createTokenBucket({ capacity, refillPerSecond, now = () => Date.now() }) {
  if (!(capacity > 0)) throw new TypeError("capacity must be a positive number");
  if (!(refillPerSecond > 0)) throw new TypeError("refillPerSecond must be a positive number");

  /** @type {Map<string, { tokens: number, at: number }>} */
  const buckets = new Map();

  // Buckets are keyed by whoever asked, and a server that runs for months is handed an unbounded number
  // of those. A bucket that has been full and idle for a whole capacity's worth of time is
  // indistinguishable from one that has never been used, so it's dropped rather than remembered.
  const IDLE_MS = (capacity / refillPerSecond) * 1000;
  let lastSweep = now();

  /**
   * Forgets buckets that have had nothing in them long enough to have refilled.
   *
   * Swept on access rather than on a timer: a timer would be a handle the process holds open (and that
   * `node --test` would wait for), and the only moment the map can grow is during an access anyway.
   */
  /** @param {number} at */
  function sweep(at) {
    if (at - lastSweep < IDLE_MS) return;
    lastSweep = at;
    for (const [key, bucket] of buckets) {
      if (at - bucket.at >= IDLE_MS) buckets.delete(key);
    }
  }

  /**
   * Tokens `bucket` holds at `at`, after refilling. The cap is the bucket's own capacity, so a client
   * that idles gets the burst and no more.
   *
   * @param {{ tokens: number, at: number }} bucket
   * @param {number} at
   */
  function refill(bucket, at) {
    return Math.min(capacity, bucket.tokens + (at - bucket.at) / 1000 * refillPerSecond);
  }

  /**
   * Takes one token for `key`, or refuses.
   *
   * Never consumes a token when refusing: a client that is turned away has taken nothing, so it can't
   * be pushed further behind by being turned away.
   *
   * @param {string} key
   * @param {number} [cost] Tokens to spend. One for a request; a caller that counts bytes would pass more.
   * @returns {RateLimitDecision}
   */
  function take(key, cost = 1) {
    const at = now();
    sweep(at);

    const existing = buckets.get(key);
    // A new client starts full, not empty: the first request of a page load is not evidence of anything.
    const bucket = existing ?? { tokens: capacity, at };

    const tokens = refill(bucket, at);
    if (tokens < cost) {
      // Recorded even on a refusal, so the refill is measured from this moment rather than from the
      // last time the client was allowed — otherwise a client that keeps asking would be credited for
      // the whole time it spent hammering and get a burst the instant it was let back in.
      buckets.set(key, { tokens, at });
      const needed = cost - tokens;
      return { allowed: false, retryAfterMs: Math.ceil((needed / refillPerSecond) * 1000), remaining: Math.floor(tokens) };
    }

    buckets.set(key, { tokens: tokens - cost, at });
    return { allowed: true, retryAfterMs: 0, remaining: Math.floor(tokens - cost) };
  }

  /**
   * Forgets one client's bucket, so it starts full again.
   *
   * The test hook, and the honest answer to "I throttled something by accident": the alternative is
   * waiting out the refill while you're trying to work out whether the server is broken.
   *
   * @param {string} key
   * @returns {boolean} whether there was a bucket to forget
   */
  function reset(key) {
    return buckets.delete(key);
  }

  /** Forgets every bucket. */
  function resetAll() {
    buckets.clear();
  }

  /**
   * Tokens `key` currently holds, refilled to now. For assertions; creates nothing.
   * @param {string} key
   */
  function peek(key) {
    const bucket = buckets.get(key);
    if (!bucket) return capacity;
    return refill(bucket, now());
  }

  return { take, reset, resetAll, peek };
}

/**
 * The limiter the server uses: a bucket per client, plus the answer to send when it's full.
 *
 * `disabled` is the whole "easy to turn off for tests" story, and it's a real mode rather than a huge
 * number: a test that drives the server hard is testing the server, and a limiter that has to be
 * out-run with a generous ceiling is a test that fails for the wrong reason someday. When disabled,
 * `check` always allows and never records anything, so no map is built at all.
 *
 * @param {{ capacity: number, refillPerSecond: number, disabled?: boolean, now?: () => number }} options
 */
export function createRateLimiter({ capacity, refillPerSecond, disabled = false, now }) {
  const bucket = disabled ? null : createTokenBucket({ capacity, refillPerSecond, now });

  return {
    /** Whether this limiter refuses anything at all. */
    enabled: bucket !== null,

    /**
     * Asks whether `key` may spend a request.
     * @param {string} key
     * @returns {RateLimitDecision}
     */
    check(key) {
      if (!bucket) return { allowed: true, retryAfterMs: 0, remaining: capacity };
      return bucket.take(key);
    },

    /** Forgets one client. Harmless when disabled. @param {string} key */
    reset(key) {
      return bucket?.reset(key) ?? false;
    },

    /** Forgets every client. Harmless when disabled. */
    resetAll() {
      bucket?.resetAll();
    },

    /**
     * Tokens `key` holds. Reports `capacity` when disabled, which is what "unthrottled" means.
     * @param {string} key
     */
    peek(key) {
      return bucket ? bucket.peek(key) : capacity;
    },
  };
}

/**
/**
 * Only the part of a request `clientKey` reads. Stated structurally rather than as
 * `import("node:http").IncomingMessage` because that's the whole dependency, and because naming the
 * Node type here would make a limiter that works on any request-shaped object need Node's types to
 * type-check.
 *
 * @typedef {object} RequestAddress
 * @property {{ remoteAddress?: string }} socket
 */

/**
 * The client identity a bucket is keyed by.
 *
 * The socket address, deliberately — not `X-Forwarded-For`. Trusting a header here would let a client
 * choose its own bucket (send a different value each time and never fill one) or spend someone else's
 * (send theirs, and throttle them instead). Behind a reverse proxy every request shares the proxy's
 * address, which makes the ceiling a per-proxy one rather than a per-client one; that's the honest
 * trade-off, and it's the safe direction to be wrong in.
 *
 * @param {RequestAddress} request
 * @returns {string}
 */
export function clientKey(request) {
  return request.socket.remoteAddress ?? "unknown";
}
