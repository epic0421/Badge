import { test } from "node:test";
import assert from "node:assert/strict";

import { isUsableVideoUrl, clipPageUrl, realVideoUrl } from "../../src/medal/clip-url.js";
import { scrapeClip } from "../../src/medal/clip.js";
import { clearUrlCache } from "../../src/medal/url-cache.js";
import { DisallowedMedalRedirectError } from "../../src/medal/outbound.js";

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

test("a clip page off-host redirect is refused without another request", async () => {
  clearUrlCache();
  const original = globalThis.fetch;
  const asked = [];
  globalThis.fetch = async (url) => {
    asked.push(String(url));
    return new Response(null, { status: 302, headers: { location: "https://evil.example/file.mp4" } });
  };
  try {
    await assert.rejects(() => clipPageUrl("off-host-redirect"), DisallowedMedalRedirectError);
    assert.deepEqual(asked, ["https://medal.tv/clips/off-host-redirect"]);
  } finally {
    globalThis.fetch = original;
    clearUrlCache();
  }
});

test("a non-OK clip page is not parsed as clip metadata", async () => {
  const original = globalThis.fetch;
  const real = "https://cdn.medal.tv/mediac/abc.mp4?auth=exp=9999999999~hmac=abc";
  globalThis.fetch = async (url) => {
    if (String(url).includes("/api/content/")) return new Response("{}", { status: 404 });
    return new Response(`<script type="application/ld+json">${JSON.stringify({ contentUrl: real })}</script>`, { status: 404 });
  };
  try {
    assert.equal((await scrapeClip("https://medal.tv/clips/abc")).url, "");
  } finally {
    globalThis.fetch = original;
  }
});

test("a non-OK redirect response cannot supply a fresh URL", async () => {
  clearUrlCache();
  const original = globalThis.fetch;
  const real = "https://cdn.medal.tv/mediac/abc.mp4?auth=exp=9999999999~hmac=abc";
  globalThis.fetch = async () => new Response(null, { status: 404, headers: { location: real } });
  try {
    assert.equal(await realVideoUrl("status-check"), "");
  } finally {
    globalThis.fetch = original;
    clearUrlCache();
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

test("cancelling the caller that started a shared lookup leaves the other caller waiting", async () => {
  clearUrlCache();
  const controller = new AbortController();
  const original = globalThis.fetch;
  let release = () => {};
  const gate = new Promise((resolve) => { release = resolve; });
  const real = "https://cdn.medal.tv/mediac/shared-first-cancel.mp4?auth=exp=9999999999~hmac=abc";
  let sharedSignal;
  globalThis.fetch = async (url, options = {}) => {
    sharedSignal = options?.signal;
    await new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, 50);
      options?.signal?.addEventListener("abort", () => {
        clearTimeout(timer);
        reject(new DOMException("aborted", "AbortError"));
      }, { once: true });
    });
    await gate;
    return new Response(`<script type="application/ld+json">${JSON.stringify({ contentUrl: real })}</script>`, { status: 200 });
  };
  try {
    const first = clipPageUrl("shared-first-cancel", { signal: controller.signal });
    const second = clipPageUrl("shared-first-cancel");
    controller.abort();
    await assert.rejects(first, { name: "AbortError" });
    release();
    assert.equal(await second, real);
    assert.equal(sharedSignal?.aborted, false, "the shared request must stay alive for the second caller");
  } finally {
    release();
    globalThis.fetch = original;
    clearUrlCache();
  }
});

test("a caller arriving after the last cancellation starts a fresh lookup", async () => {
  clearUrlCache();
  const controller = new AbortController();
  const original = globalThis.fetch;
  const real = "https://cdn.medal.tv/mediac/fresh-after-cancel.mp4?auth=exp=9999999999~hmac=abc";
  let requests = 0;
  let markStarted = () => {};
  const started = new Promise((resolve) => { markStarted = resolve; });
  globalThis.fetch = async (url, options = {}) => {
    requests += 1;
    markStarted();
    if (requests === 1) {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, 50);
        options?.signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          reject(new DOMException("aborted", "AbortError"));
        }, { once: true });
      });
    }
    return new Response(`<script type="application/ld+json">${JSON.stringify({ contentUrl: real })}</script>`, { status: 200 });
  };
  try {
    const first = clipPageUrl("fresh-after-cancel", { signal: controller.signal });
    await started;
    controller.abort();
    await assert.rejects(first, { name: "AbortError" });
    assert.equal(await clipPageUrl("fresh-after-cancel"), real);
    assert.equal(requests, 2, "the aborted entry must not be reused by the new caller");
  } finally {
    globalThis.fetch = original;
    clearUrlCache();
  }
});

test("a late successful shared lookup is not cached after the last caller cancels", async () => {
  clearUrlCache();
  const controller = new AbortController();
  const original = globalThis.fetch;
  let release = () => {};
  const gate = new Promise((resolve) => { release = resolve; });
  let markStarted = () => {};
  const started = new Promise((resolve) => { markStarted = resolve; });
  let markBodyRead = () => {};
  const bodyRead = new Promise((resolve) => { markBodyRead = resolve; });
  let requests = 0;
  const firstUrl = "https://cdn.medal.tv/mediac/late-first.mp4?auth=exp=9999999999~hmac=abc";
  const secondUrl = "https://cdn.medal.tv/mediac/late-second.mp4?auth=exp=9999999999~hmac=abc";
  const html = (url) => `<script type="application/ld+json">${JSON.stringify({ contentUrl: url })}</script>`;
  globalThis.fetch = async () => {
    requests += 1;
    markStarted();
    if (requests === 1) {
      await gate;
      return new Response(new ReadableStream({
        pull(controller) {
          markBodyRead();
          controller.enqueue(new TextEncoder().encode(html(firstUrl)));
          controller.close();
        },
      }), { status: 200 });
    }
    return new Response(html(secondUrl), { status: 200 });
  };
  try {
    const first = clipPageUrl("late-shared-cache", { signal: controller.signal });
    await started;
    controller.abort();
    await assert.rejects(first, { name: "AbortError" });
    release();
    await bodyRead;
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(await clipPageUrl("late-shared-cache"), secondUrl);
    assert.equal(requests, 2, "the cancelled producer must not supply the next lookup");
  } finally {
    release();
    globalThis.fetch = original;
    clearUrlCache();
  }
});

test("a direct API answer cannot return after cancellation", async () => {
  const controller = new AbortController();
  const original = globalThis.fetch;
  let release = () => {};
  const gate = new Promise((resolve) => { release = resolve; });
  let markStarted = () => {};
  const started = new Promise((resolve) => { markStarted = resolve; });
  globalThis.fetch = async (url) => {
    if (String(url).includes("/api/content/")) {
      markStarted();
      await gate;
      return new Response(JSON.stringify({
        contentUrl: "https://cdn.medal.tv/mediac/late-api.mp4?auth=exp=9999999999~hmac=abc",
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response("not found", { status: 404 });
  };
  try {
    const resultPromise = scrapeClip("https://medal.tv/clips/late-api", { signal: controller.signal });
    await started;
    controller.abort();
    release();
    assert.equal((await resultPromise).url, "");
  } finally {
    release();
    globalThis.fetch = original;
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
