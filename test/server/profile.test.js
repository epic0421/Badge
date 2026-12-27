import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// The profile page is the one request that gates a whole profile read, and Medal rate-limits it
// readily. It answers 429 with `retry-after: 10`, and every delay in the retry list is shorter than
// that — so a caller that ignores the header spends all of its retries inside the same closed window
// and gives up on a profile that exists. ./clip-url.js documents the measured size of that mistake
// for the clip page (19 of 67 throttled clips recovered versus 255 of 256); this pins the same
// behaviour for the profile page.

// A throwaway data folder, so importing the guest pool never reads a developer's cached guests.
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "badge-profile-data-"));

const { scrapeProfile } = await import("../../src/medal/profile.js");

test("a rate-limited profile page waits out the retry-after it was given", async () => {
  const stamps = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url) => {
    stamps.push(performance.now());
    if (stamps.length === 1) {
      return new Response("slow down", { status: 429, headers: { "retry-after": "0.02" } });
    }
    // No profileId in the body, so the read stops here and the only thing under test is the wait.
    return new Response("<html><body>no id here</body></html>", { status: 200 });
  };
  try {
    const result = await scrapeProfile("https://medal.tv/u/exampleuser");
    assert.equal(stamps.length, 2, "the page was retried once");
    assert.equal(result.error, "Couldn't find that profile.");

    // Honouring the header waits ~20ms; ignoring it waits the first delay in the list, 1000ms.
    const waited = stamps[1] - stamps[0];
    assert.ok(waited < 400, `waited out retry-after (${Math.round(waited)}ms), not the 1000ms delay list`);
  } finally {
    globalThis.fetch = original;
  }
});

test("a short profile page aborts its unused prefetch requests", async () => {
  const original = globalThis.fetch;
  let aborted = 0;
  const pending = [];
  const clip = {
    contentId: "one",
    contentTitle: "One",
    contentUrl: "https://cdn.medal.tv/mediac/one.mp4",
    contentShareUrl: "https://medal.tv/clips/one",
    created: 1700000000,
  };
  globalThis.fetch = async (url, options = {}) => {
    const href = String(url);
    if (href === "https://medal.tv/u/exampleuser") {
      return new Response('<script>"profileId":"123"</script>', { status: 200 });
    }
    if (href === "https://medal.tv/api/users") {
      return new Response(JSON.stringify({ auth: { userId: "guest", key: "key" } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (href.startsWith("https://medal.tv/api/content?")) {
      const offset = new URL(href).searchParams.get("offset");
      if (offset === "0") {
        return new Response(JSON.stringify([clip]), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Promise((resolve, reject) => {
        options.signal?.addEventListener("abort", () => {
          aborted += 1;
          reject(new DOMException("aborted", "AbortError"));
        }, { once: true });
        pending.push(() => resolve(new Response("[]", {
          status: 200,
          headers: { "content-type": "application/json" },
        })));
      });
    }
    return new Response("not found", { status: 404 });
  };
  try {
    const result = await scrapeProfile("https://medal.tv/u/exampleuser");
    assert.equal(result.clips.length, 1);
    assert.equal(aborted, 3, "the three unused prefetch requests must be aborted before the walk returns");
  } finally {
    for (const release of pending) release();
    globalThis.fetch = original;
  }
});

test("cancelling a profile read aborts the profile page request", async () => {
  const controller = new AbortController();
  const original = globalThis.fetch;
  let pageSignal;
  let pageCompleted = false;
  globalThis.fetch = async (url, options = {}) => {
    pageSignal = options?.signal;
    await new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, 80);
      options?.signal?.addEventListener("abort", () => {
        clearTimeout(timer);
        reject(new Error("aborted"));
      }, { once: true });
    });
    pageCompleted = true;
    return new Response("<html><body>no id here</body></html>", { status: 200 });
  };
  const abortTimer = setTimeout(() => controller.abort(), 10);
  try {
    await scrapeProfile("https://medal.tv/u/exampleuser", { signal: controller.signal });
    assert.equal(pageCompleted, false, "the profile page must not finish after cancellation");
    assert.equal(pageSignal?.aborted, true, "the profile page must receive the caller's signal");
  } finally {
    clearTimeout(abortTimer);
    globalThis.fetch = original;
  }
});

function profileJson(value, status = 200) {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
}

/** A profile whose first page is full and whose second page has the requested failure. */
function failedProfileFetch(failure) {
  return async (url) => {
    const href = String(url);
    if (href === "https://medal.tv/u/exampleuser") {
      return new Response('<script>"profileId":"123"</script>', { status: 200 });
    }
    if (href === "https://medal.tv/api/users") {
      return profileJson({ auth: { userId: "guest", key: "key" } });
    }
    if (href === "https://medal.tv/api/users/123/categories") return profileJson([]);
    if (href.startsWith("https://medal.tv/api/content?")) {
      const offset = new URL(href).searchParams.get("offset");
      if (offset === "0") {
        return profileJson(Array.from({ length: 60 }, (_, i) => ({
          contentId: `clip-${i}`,
          contentTitle: `Clip ${i}`,
          contentUrl: `https://cdn.medal.tv/mediac/clip-${i}.mp4`,
          contentShareUrl: `https://medal.tv/clips/clip-${i}`,
          created: 1700000000 + i,
        })));
      }
      if (offset === "60") return failure();
      return profileJson([]);
    }
    return new Response("not found", { status: 404 });
  };
}

const crawlFailures = [
  { label: "HTTP 429 rate limiting", pattern: /rate limited/, response: () => new Response("slow down", { status: 429 }) },
  { label: "a network failure", pattern: /couldn't be reached/, response: () => { throw new TypeError("fetch failed"); } },
  { label: "an HTTP 5xx response", pattern: /server error/, response: () => new Response("unavailable", { status: 503 }) },
  { label: "an invalid response", pattern: /invalid response/, response: () => new Response("not json", { status: 200 }) },
  { label: "another HTTP error", pattern: /response couldn't be read/, response: () => new Response("missing", { status: 404 }) },
];

for (const failure of crawlFailures) {
  test(`a profile crawl reports ${failure.label} and keeps discovered clips`, async () => {
    const original = globalThis.fetch;
    globalThis.fetch = failedProfileFetch(failure.response);
    try {
      const result = await scrapeProfile("https://medal.tv/u/exampleuser");
      assert.equal(result.clips.length, 60, "the first page must survive the later failure");
      assert.equal(result.error, "", "a partial profile is not reported as a whole-profile failure");
      assert.match(result.note, failure.pattern);
    } finally {
      globalThis.fetch = original;
    }
  });
}
