import { test } from "node:test";
import assert from "node:assert/strict";
import { listenerCount } from "node:events";

import { DisallowedRedirectError, isAllowedVideoUrl, fetchRange, fetchVideo } from "../../src/cdn/client.js";
import { CDN_CONNECTIONS } from "../../src/config.js";

test("only https cdn.medal.tv on the default port is allowed", () => {
  assert.equal(isAllowedVideoUrl("https://cdn.medal.tv/a/b.mp4"), true);
  assert.equal(isAllowedVideoUrl("https://cdn.medal.tv/"), true);

  // Right hostname, wrong service: an explicit port is a different listener.
  assert.equal(isAllowedVideoUrl("https://cdn.medal.tv:4443/a.mp4"), false);
  assert.equal(isAllowedVideoUrl("https://cdn.medal.tv:80/a.mp4"), false);
  // Plain text is spoofable on the way to the browser.
  assert.equal(isAllowedVideoUrl("http://cdn.medal.tv/a.mp4"), false);
  // Suffix tricks.
  assert.equal(isAllowedVideoUrl("https://cdn.medal.tv.evil.test/a.mp4"), false);
  assert.equal(isAllowedVideoUrl("https://evil.test/#https://cdn.medal.tv/a.mp4"), false);
  assert.equal(isAllowedVideoUrl("https://cdn.medal.tv@evil.test/a.mp4"), false);
  // And the page host, which is not where the videos are.
  assert.equal(isAllowedVideoUrl("https://medal.tv/clips/abc"), false);
  assert.equal(isAllowedVideoUrl("file:///etc/passwd"), false);
  assert.equal(isAllowedVideoUrl(""), false);
  assert.equal(isAllowedVideoUrl(null), false);
  assert.equal(isAllowedVideoUrl(undefined), false);
  assert.equal(isAllowedVideoUrl({}), false);
});

test("fetchRange leaves no abort listener behind on the caller's signal", async () => {
  const original = globalThis.fetch;
  const url = "https://cdn.medal.tv/mediac/abc.mp4?auth=x";
  globalThis.fetch = async () => new Response(new Uint8Array([1, 2, 3]), { status: 206 });

  // One signal for a whole batch is what the job's cancel button is. A save opens hundreds of
  // ranged requests against it, so a listener kept per piece means the job retains one for every
  // piece it has ever fetched — and an AbortSignal never warns about that the way an EventEmitter
  // would, so it grows silently.
  const controller = new AbortController();
  try {
    for (let i = 0; i < 25; i++) {
      await fetchRange(url, i * 10, i * 10 + 9, controller.signal);
    }
    assert.equal(listenerCount(controller.signal, "abort"), 0, "every piece should detach its handler");
  } finally {
    globalThis.fetch = original;
  }
});

test("a piece cancelled while queued for a socket never fetches", async () => {
  const original = globalThis.fetch;
  const url = "https://cdn.medal.tv/mediac/abc.mp4";
  let asked = 0;
  let releaseHolders;
  const held = new Promise((resolve) => {
    releaseHolders = resolve;
  });

  // Every holder hangs, so the pool is genuinely full and the ninth request is genuinely queued.
  globalThis.fetch = async () => {
    asked += 1;
    await held;
    return new Response(new Uint8Array([1]), { status: 206 });
  };

  try {
    const holders = Array.from({ length: CDN_CONNECTIONS }, () => fetchRange(url, 0, 9, new AbortController().signal));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(asked, CDN_CONNECTIONS, "the pool should be full");

    const queued = fetchRange(url, 0, 9, new AbortController().signal);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(asked, CDN_CONNECTIONS, "a queued piece must not fetch before it has a slot");

    const cancelled = new AbortController();
    const refused = fetchRange(url, 0, 9, cancelled.signal);
    cancelled.abort();
    await assert.rejects(refused, /aborted/);
    assert.equal(asked, CDN_CONNECTIONS, "cancelling should have taken the piece out of the queue");

    // The pool still works for everyone else, and the piece that was queued before the cancelled
    // one still gets its slot.
    releaseHolders();
    await Promise.all(holders);
    await queued;
    assert.equal(asked, CDN_CONNECTIONS + 1);
  } finally {
    globalThis.fetch = original;
  }
});

// `redirect: "manual"` hands back every hop as a live response. A hop we decline to read — because
// we're following it, or refusing it — still owns a connection until its body is settled, so a
// five-hop chain used to park five sockets, and the CDN pool is the whole budget the next clip is
// waiting on.
test("every redirect hop is released, whether it's followed or refused", async () => {
  const original = globalThis.fetch;
  const hops = [
    { status: 302, location: "https://cdn.medal.tv/a.mp4" },
    { status: 301, location: "https://cdn.medal.tv/b.mp4" },
  ];
  const bodies = [];

  globalThis.fetch = async (url) => {
    const hop = hops.shift();
    const body = new ReadableStream({ cancel: () => bodies.push("cancelled") });
    if (hop) {
      // A 3xx with a body is unusual but legal, and it's the one that leaks.
      return new Response(body, { status: hop.status, headers: { location: hop.location } });
    }
    return new Response(new Uint8Array([1]), { status: 206 });
  };

  let response;
  try {
    response = await fetchVideo("https://cdn.medal.tv/start.mp4", undefined, new AbortController().signal);
    assert.equal(response.status, 206);
    assert.deepEqual(bodies, ["cancelled", "cancelled"], "both hops gave their socket back");
  } finally {
    await response?.body?.cancel().catch(() => {});
    globalThis.fetch = original;
  }
});

test("a refused off-host hop releases its body before the error is thrown", async () => {
  const original = globalThis.fetch;
  let cancelled = false;
  globalThis.fetch = async () =>
    new Response(new ReadableStream({ cancel: () => (cancelled = true) }), {
      status: 302,
      headers: { location: "https://evil.test/clip.mp4" },
    });
  try {
    await assert.rejects(() => fetchVideo("https://cdn.medal.tv/a.mp4", undefined, new AbortController().signal), DisallowedRedirectError);
    assert.equal(cancelled, true, "the hop's socket is released even on the refusal path");
  } finally {
    globalThis.fetch = original;
  }
});

test("fetchRange releases a refused range's body", async () => {
  const original = globalThis.fetch;
  let cancelled = false;
  globalThis.fetch = async () =>
    new Response(new ReadableStream({ cancel: () => (cancelled = true) }), { status: 200 });
  try {
    // A CDN that ignores Range answers 200; `fetchRange` reports that as "this file won't split".
    assert.equal(await fetchRange("https://cdn.medal.tv/a.mp4", 0, 9, new AbortController().signal), null);
    assert.equal(cancelled, true);
  } finally {
    globalThis.fetch = original;
  }
});
