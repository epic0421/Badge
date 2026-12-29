import { test } from "node:test";
import assert from "node:assert/strict";
import { listenerCount } from "node:events";

import { readBodyChunks, readMedalBody } from "../../src/utils/response.js";

test("readBodyChunks yields chunks and detaches its abort listener", async () => {
  const response = new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array([1]));
      controller.enqueue(new Uint8Array([2, 3]));
      controller.close();
    },
  }));
  const controller = new AbortController();
  const chunks = [];
  for await (const chunk of readBodyChunks(response, { signal: controller.signal, idleTimeoutMs: 1_000 })) {
    chunks.push([...chunk]);
  }
  assert.deepEqual(chunks, [[1], [2, 3]]);
  assert.equal(listenerCount(controller.signal, "abort"), 0);
});

test("readBodyChunks cancels the reader on early exit", async () => {
  let cancelled = false;
  const response = new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array([1]));
    },
    cancel() {
      cancelled = true;
    },
  }));
  const controller = new AbortController();
  for await (const _ of readBodyChunks(response, { signal: controller.signal, idleTimeoutMs: 1_000 })) {
    break;
  }
  assert.equal(cancelled, true);
  assert.equal(listenerCount(controller.signal, "abort"), 0);
});

test("readBodyChunks can leave a completed reader open when requested", async () => {
  let cancelled = false;
  const response = new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array([1]));
      controller.close();
    },
    cancel() {
      cancelled = true;
    },
  }));
  for await (const _ of readBodyChunks(response, { idleTimeoutMs: 1_000, cancelOnExit: false })) {
    // Normal completion does not require cancellation.
  }
  assert.equal(cancelled, false);
});

test("readBodyChunks rejects on abort and cleans up the reader", async () => {
  let cancelled = false;
  const response = new Response(new ReadableStream({
    pull() {
      return new Promise(() => {});
    },
    cancel() {
      cancelled = true;
    },
  }));
  const controller = new AbortController();
  const consuming = (async () => {
    for await (const _ of readBodyChunks(response, { signal: controller.signal, idleTimeoutMs: 1_000 })) {
      // The pending read should be interrupted by abort.
    }
  })();
  await new Promise((resolve) => setImmediate(resolve));
  controller.abort();
  await assert.rejects(consuming, /aborted/);
  assert.equal(cancelled, true);
  assert.equal(listenerCount(controller.signal, "abort"), 0);
});

test("readMedalBody refuses an oversized stream and cancels it", async () => {
  let cancelled = false;
  const response = new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array([1, 2, 3, 4, 5]));
    },
    cancel() {
      cancelled = true;
    },
  }));
  await assert.rejects(() => readMedalBody(response, { maxBytes: 4 }), /too large/);
  assert.equal(cancelled, true);
});

test("readMedalBody rejects a declared oversized response before reading it", async () => {
  let cancelled = false;
  const response = new Response(new ReadableStream({
    cancel() {
      cancelled = true;
    },
  }), { headers: { "content-length": "5" } });
  await assert.rejects(() => readMedalBody(response, { maxBytes: 4 }), /too large/);
  assert.equal(cancelled, true);
});
