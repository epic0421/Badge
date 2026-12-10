import { test } from "node:test";
import assert from "node:assert/strict";
import { listenerCount } from "node:events";

import { isAllowedVideoUrl, fetchRange } from "../../src/cdn/client.js";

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
