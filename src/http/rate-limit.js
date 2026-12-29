// @ts-check

/**
 * @typedef {object} RateLimitDecision
 * @property {boolean} allowed
 * @property {number} retryAfterMs
 * @property {number} remaining
 */

/** @typedef {(now?: number) => number} Clock */

/**
 * Create a token bucket with burst capacity and sustained refill rate.
 *
 * @param {{ capacity: number, refillPerSecond: number, now?: () => number }} options
 */
export function createTokenBucket({ capacity, refillPerSecond, now = () => Date.now() }) {
  if (!Number.isSafeInteger(capacity) || capacity < 1) throw new TypeError("capacity must be a positive integer");
  if (!Number.isFinite(refillPerSecond) || refillPerSecond <= 0) throw new TypeError("refillPerSecond must be a positive number");

  /** @type {Map<string, { tokens: number, at: number }>} */
  const buckets = new Map();

  const IDLE_MS = (capacity / refillPerSecond) * 1000;
  let lastSweep = now();

  /** Remove idle buckets. @param {number} at */
  function sweep(at) {
    if (at - lastSweep < IDLE_MS) return;
    lastSweep = at;
    for (const [key, bucket] of buckets) {
      if (at - bucket.at >= IDLE_MS) buckets.delete(key);
    }
  }

  /**
   * Refill a bucket to a timestamp.
   *
   * @param {{ tokens: number, at: number }} bucket
   * @param {number} at
   */
  function refill(bucket, at) {
    return Math.min(capacity, bucket.tokens + (at - bucket.at) / 1000 * refillPerSecond);
  }

  /**
   * Take one token or refuse without consuming one.
   *
   * @param {string} key
   * @param {number} [cost]
   * @returns {RateLimitDecision}
   */
  function take(key, cost = 1) {
    const at = now();
    sweep(at);

    const existing = buckets.get(key);
    const bucket = existing ?? { tokens: capacity, at };

    const tokens = refill(bucket, at);
    if (tokens < cost) {
      buckets.set(key, { tokens, at });
      const needed = cost - tokens;
      return { allowed: false, retryAfterMs: Math.ceil((needed / refillPerSecond) * 1000), remaining: Math.floor(tokens) };
    }

    buckets.set(key, { tokens: tokens - cost, at });
    return { allowed: true, retryAfterMs: 0, remaining: Math.floor(tokens - cost) };
  }

  /**
   * Reset one client's bucket.
   *
   * @param {string} key
   * @returns {boolean}
   */
  function reset(key) {
    return buckets.delete(key);
  }

  /** Reset all buckets. */
  function resetAll() {
    buckets.clear();
  }

  /**
   * Read a client's tokens without creating a bucket.
   *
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
 * Create the server limiter, optionally disabled.
 *
 * @param {{ capacity: number, refillPerSecond: number, disabled?: boolean, now?: () => number }} options
 */
export function createRateLimiter({ capacity, refillPerSecond, disabled = false, now }) {
  const bucket = disabled ? null : createTokenBucket({ capacity, refillPerSecond, now });

  return {
    /** Whether limiting is enabled. */
    enabled: bucket !== null,

    /**
     * Check a request.
     *
     * @param {string} key
     * @returns {RateLimitDecision}
     */
    check(key) {
      if (!bucket) return { allowed: true, retryAfterMs: 0, remaining: capacity };
      return bucket.take(key);
    },

    /** Reset one client. @param {string} key */
    reset(key) {
      return bucket?.reset(key) ?? false;
    },

    /** Reset all clients. */
    resetAll() {
      bucket?.resetAll();
    },

    /**
     * Read tokens, or capacity when disabled.
     *
     * @param {string} key
     */
    peek(key) {
      return bucket ? bucket.peek(key) : capacity;
    },
  };
}

/**
 * @typedef {object} RequestAddress
 * @property {{ remoteAddress?: string }} socket
 */

/**
 * Key buckets by socket address; forwarding headers are not trusted.
 *
 * @param {RequestAddress} request
 * @returns {string}
 */
export function clientKey(request) {
  return request.socket.remoteAddress ?? "unknown";
}
