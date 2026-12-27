import { test } from "node:test";
import assert from "node:assert/strict";

import { requestJson } from "../../public/js/lib/http.js";
import { loadQueue } from "../../public/js/app/queue.js";

function stalledFetch(signalOut) {
  return (url, init) => {
    signalOut.value = init?.signal;
    return new Promise((resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
    });
  };
}

test("a stalled JSON request times out and aborts its signal", async () => {
  const signal = { value: null };
  const answer = await requestJson(stalledFetch(signal), "/draft", undefined, { timeoutMs: 20 });

  assert.equal(answer, null);
  assert.equal(signal.value?.aborted, true, "the deadline must cancel the request, not just stop waiting");
});

test("the deadline also covers a stalled response body", async () => {
  const fetchImpl = (url, init) => Promise.resolve({
    ok: true,
    status: 200,
    text: () => new Promise((resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
    }),
  });

  assert.equal(await requestJson(fetchImpl, "/draft", undefined, { timeoutMs: 20 }), null);
});

test("a caller can cancel a request that has a deadline", async () => {
  const controller = new AbortController();
  const signal = { value: null };
  const pending = requestJson(stalledFetch(signal), "/draft", { signal: controller.signal }, { timeoutMs: 1_000 });

  controller.abort();
  assert.equal(await pending, null);
  assert.equal(signal.value?.aborted, true);
});

test("a queue read honors the startup deadline", async () => {
  const original = globalThis.fetch;
  const signal = { value: null };
  globalThis.fetch = stalledFetch(signal);
  try {
    assert.equal(await loadQueue({ timeoutMs: 20 }), null);
    assert.equal(signal.value?.aborted, true);
  } finally {
    globalThis.fetch = original;
  }
});
