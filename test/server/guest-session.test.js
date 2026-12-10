import { test } from "node:test";
import assert from "node:assert/strict";

import { fetchWithRetry } from "../../src/medal/guest-session.js";

/**
 * Stubs fetch with the given statuses and returns { calls, restore }. `headers` may be a
 * function of the attempt index so a test can send `retry-after` on some responses only.
 */
function stubFetch(statuses, headers = () => ({})) {
  const original = globalThis.fetch;
  const calls = [];

  globalThis.fetch = async (url, options) => {
    const attempt = calls.length;
    calls.push({ url, options });
    const status = statuses[Math.min(attempt, statuses.length - 1)];
    return new Response(status === 200 ? "ok" : "nope", {
      status,
      headers: headers(attempt),
    });
  };

  return { calls, restore: () => (globalThis.fetch = original) };
}

const RETRYABLE = new Set([429, 500, 502, 503, 504]);
const elapsedSince = (start) => performance.now() - start;

test("fetchWithRetry retries a transient status and returns the eventual success", async () => {
  const fetchStub = stubFetch([503, 200]);
  try {
    const response = await fetchWithRetry("https://example.test/a", {
      retryStatuses: RETRYABLE,
      retryDelays: [10],
    });
    assert.equal(response.status, 200);
    assert.equal(fetchStub.calls.length, 2);
  } finally {
    fetchStub.restore();
  }
});

test("fetchWithRetry waits out the retry-after it is told to wait", async () => {
  // The delay list is long on purpose: if the header is ignored this test takes 5s, not 50ms.
  const fetchStub = stubFetch([429, 200], () => ({ "retry-after": "0.05" }));
  const start = performance.now();
  try {
    const response = await fetchWithRetry("https://example.test/a", {
      retryStatuses: RETRYABLE,
      retryDelays: [5000],
      honorRetryAfter: true,
    });
    assert.equal(response.status, 200);
    assert.equal(fetchStub.calls.length, 2);
    assert.ok(elapsedSince(start) < 1000, `waited ${elapsedSince(start)}ms, expected ~50ms`);
  } finally {
    fetchStub.restore();
  }
});

test("fetchWithRetry caps a retry-after that asks for too long", async () => {
  const fetchStub = stubFetch([429, 200], () => ({ "retry-after": "3600" }));
  const start = performance.now();
  try {
    const response = await fetchWithRetry("https://example.test/a", {
      retryStatuses: RETRYABLE,
      retryDelays: [10],
      honorRetryAfter: true,
      maxRetryWaitMs: 50,
    });
    assert.equal(response.status, 200);
    assert.ok(elapsedSince(start) < 1000, `waited ${elapsedSince(start)}ms, expected ~50ms`);
  } finally {
    fetchStub.restore();
  }
});

test("a retry-after is ignored unless the caller asks for it", async () => {
  // The clip-page limit is the only place that wants the header honoured; the API's 429 means
  // "swap your guest", not "wait", and is handled by apiGet instead.
  const fetchStub = stubFetch([429, 200], () => ({ "retry-after": "0.05" }));
  const start = performance.now();
  try {
    const response = await fetchWithRetry("https://example.test/a", {
      retryStatuses: RETRYABLE,
      retryDelays: [5000],
    });
    assert.equal(response.status, 200);
    assert.ok(elapsedSince(start) > 1000, "should have used the delay list, not the header");
  } finally {
    fetchStub.restore();
  }
});

test("a response without retry-after falls back to the delay list", async () => {
  // Number(null) is 0, so a missing header read as a number would mean "retry immediately" and
  // hammer the endpoint that just asked us to slow down.
  const fetchStub = stubFetch([429, 200]);
  const start = performance.now();
  try {
    const response = await fetchWithRetry("https://example.test/a", {
      retryStatuses: RETRYABLE,
      retryDelays: [400],
      honorRetryAfter: true,
    });
    assert.equal(response.status, 200);
    assert.ok(elapsedSince(start) >= 300, `retried after ${elapsedSince(start)}ms, expected ~400ms`);
  } finally {
    fetchStub.restore();
  }
});

test("a retry-after that isn't a number falls back to the delay list", async () => {
  const fetchStub = stubFetch([429, 200], () => ({ "retry-after": "Wed, 21 Oct 2015 07:28:00 GMT" }));
  const start = performance.now();
  try {
    const response = await fetchWithRetry("https://example.test/a", {
      retryStatuses: RETRYABLE,
      retryDelays: [400],
      honorRetryAfter: true,
    });
    assert.equal(response.status, 200);
    assert.ok(elapsedSince(start) >= 300, `retried after ${elapsedSince(start)}ms, expected ~400ms`);
  } finally {
    fetchStub.restore();
  }
});

test("fetchWithRetry gives up after exhausting its retries", async () => {
  const fetchStub = stubFetch([429]);
  try {
    const response = await fetchWithRetry("https://example.test/a", {
      retryStatuses: RETRYABLE,
      retryDelays: [1, 1],
      honorRetryAfter: true,
    });
    // The last response is handed back rather than thrown, so callers can report the status.
    assert.equal(response.status, 429);
    assert.equal(fetchStub.calls.length, 3);
  } finally {
    fetchStub.restore();
  }
});

test("fetchWithRetry releases the socket of every response it retries", async () => {
  let cancelled = 0;
  const original = globalThis.fetch;
  globalThis.fetch = async () => {
    const body = new ReadableStream({
      cancel() {
        cancelled++;
      },
    });
    return new Response(body, { status: 429, headers: { "retry-after": "0" } });
  };
  try {
    const response = await fetchWithRetry("https://example.test/a", {
      retryStatuses: RETRYABLE,
      retryDelays: [1, 1],
      honorRetryAfter: true,
    });
    // Undrained bodies hold their socket until it times out, and a batch of these parks the pool.
    assert.equal(cancelled, 2);
    await response.body?.cancel().catch(() => {});
  } finally {
    globalThis.fetch = original;
  }
});
