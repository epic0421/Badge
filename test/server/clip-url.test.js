import { test } from "node:test";
import assert from "node:assert/strict";

import { isUsableVideoUrl, clipPageUrl } from "../../src/medal/clip-url.js";
import { scrapeClip } from "../../src/medal/clip.js";
import { clearUrlCache } from "../../src/medal/url-cache.js";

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

test("a cancelled stand-in lookup does not finish its fallback request", async () => {
  clearUrlCache();
  const controller = new AbortController();
  const original = globalThis.fetch;
  let redirectCompleted = false;
  globalThis.fetch = async (url, options = {}) => {
    const href = String(url);
    if (href.includes("/socialVideoUrl")) {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, 80);
        options?.signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          reject(new Error("aborted"));
        }, { once: true });
      });
      redirectCompleted = true;
      return new Response(null, {
        status: 307,
        headers: { location: "https://cdn.medal.tv/mediac/real.mp4?auth=exp=9999999999~hmac=abc" },
      });
    }
    if (href.includes("/api/content/")) {
      return new Response(JSON.stringify({
        contentUrl: "https://cdn.medal.tv/assets/video/privacy-protected-guest-1080p.mp4",
        contentTitle: "stand-in",
        poster: { displayName: "tester" },
        category: { categoryName: "game" },
        created: 1700000000,
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response("not stubbed", { status: 404 });
  };
  const abortTimer = setTimeout(() => controller.abort(), 10);
  try {
    const result = await scrapeClip("https://medal.tv/clips/cancel-stand-in", { signal: controller.signal });
    assert.equal(result.url, "", "a cancelled scrape must not return a fallback URL");
    assert.equal(redirectCompleted, false, "the fallback request must be aborted, not allowed to finish");
  } finally {
    clearTimeout(abortTimer);
    globalThis.fetch = original;
    clearUrlCache();
  }
});

test("a cancelled caller does not receive a shared clip URL", async () => {
  clearUrlCache();
  const controller = new AbortController();
  const original = globalThis.fetch;
  let release = () => {};
  const gate = new Promise((resolve) => { release = resolve; });
  const real = "https://cdn.medal.tv/mediac/shared.mp4?auth=exp=9999999999~hmac=abc";
  globalThis.fetch = async () => {
    await gate;
    return new Response(`<script type="application/ld+json">${JSON.stringify({ contentUrl: real })}</script>`, { status: 200 });
  };
  try {
    const first = clipPageUrl("shared-cancel");
    const second = clipPageUrl("shared-cancel", { signal: controller.signal });
    controller.abort();
    release();
    assert.equal(await first, real, "the other caller still gets the shared answer");
    await assert.rejects(second, { name: "AbortError" }, "a cancelled caller must not receive the late URL");
  } finally {
    release();
    globalThis.fetch = original;
    clearUrlCache();
  }
});

test("a cancelled meta redirect cannot return a clip", async () => {
  clearUrlCache();
  const controller = new AbortController();
  const original = globalThis.fetch;
  let redirectSignal;
  let redirectCompleted = false;
  globalThis.fetch = async (url, options = {}) => {
    const href = String(url);
    if (href.includes("/api/content/")) return new Response("not found", { status: 404 });
    if (href === "https://medal.tv/clips/cancel-meta") {
      return new Response('<meta property="og:video:secure_url" content="https://medal.tv/redirect/cancel-meta">', { status: 200 });
    }
    if (href === "https://medal.tv/redirect/cancel-meta") {
      redirectSignal = options?.signal;
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, 80);
        options?.signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          reject(new Error("aborted"));
        }, { once: true });
      });
      redirectCompleted = true;
      return new Response(null, {
        status: 307,
        headers: { location: "https://cdn.medal.tv/mediac/late.mp4?auth=exp=9999999999~hmac=abc" },
      });
    }
    return new Response("not stubbed", { status: 404 });
  };
  const abortTimer = setTimeout(() => controller.abort(), 10);
  try {
    const result = await scrapeClip("https://medal.tv/clips/cancel-meta", { signal: controller.signal });
    assert.equal(result.url, "", "a cancelled scrape must not return a late clip");
    assert.equal(redirectCompleted, false, "the redirect request must be aborted");
    assert.equal(redirectSignal?.aborted, true, "the caller's signal must reach the redirect");
  } finally {
    clearTimeout(abortTimer);
    globalThis.fetch = original;
    clearUrlCache();
  }
});
