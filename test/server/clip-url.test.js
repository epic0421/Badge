import { test } from "node:test";
import assert from "node:assert/strict";

import { isUsableVideoUrl, clipPageUrl } from "../../src/medal/clip-url.js";

test("isUsableVideoUrl accepts a real clip file on the CDN", () => {
  assert.equal(isUsableVideoUrl("https://cdn.medal.tv/mediac/1bbbbbbbbbbbbb.mp4?auth=x"), true);
  // Originals don't only live under /mediac/.
  assert.equal(isUsableVideoUrl("https://cdn.medal.tv/mediap/abc.mp4?auth=x"), true);
  assert.equal(isUsableVideoUrl("https://cdn.medal.tv/source/100000/abc.mp4?auth=x"), true);
});

test("isUsableVideoUrl refuses Medal's stand-in", () => {
  assert.equal(isUsableVideoUrl("https://cdn.medal.tv/assets/video/privacy-protected-guest-1080p.mp4"), false);
});

test("isUsableVideoUrl refuses Medal's share re-encode", () => {
  assert.equal(isUsableVideoUrl("https://cdn.medal.tv/ugcc/content-social/cccccccccccc.mp4?auth=x"), false);
});

test("isUsableVideoUrl refuses anything off Medal's CDN", () => {
  // This is the only gate a `location` header passes before it can be downloaded, so it has to
  // be as strict as /proxy's own allow-list.
  assert.equal(isUsableVideoUrl("https://evil.test/a.mp4"), false);
  assert.equal(isUsableVideoUrl("https://cdn.medal.tv.evil.test/a.mp4"), false);
  assert.equal(isUsableVideoUrl("http://cdn.medal.tv/a.mp4"), false);
  assert.equal(isUsableVideoUrl("https://cdn.medal.tv:4443/a.mp4"), false);
  assert.equal(isUsableVideoUrl(""), false);
  assert.equal(isUsableVideoUrl(undefined), false);
});

test("a clip page that answers with a bad status releases its socket instead of parking it", async () => {
  // `fetchWithRetry` drains every response it retries but hands the final one back undrained, so the
  // caller owns it. A page that 404s is never retried and never read here, so without an explicit
  // drain the socket stays out of the pool until it times out — and a walk over a thousand clips
  // would park a thousand of them.
  let cancelled = 0;
  const original = globalThis.fetch;
  globalThis.fetch = async () => {
    const body = new ReadableStream({ cancel: () => cancelled++ });
    return new Response(body, { status: 404 });
  };
  try {
    // A clip id nothing else in the suite touches, so the url cache can't answer from memory.
    const url = await clipPageUrl("drain-check-clip");
    assert.equal(url, "", "a page that refused is an empty answer, not a throw");
    assert.equal(cancelled, 1, "the refused response's body must be cancelled exactly once");
  } finally {
    globalThis.fetch = original;
  }
});
