import { test } from "node:test";
import assert from "node:assert/strict";

import { clearUrlCache } from "../../src/medal/url-cache.js";
import { realVideoUrl } from "../../src/medal/clip-url.js";

/**
 * A signed url whose deadline is `seconds` from now, shaped like the ones Medal actually sends:
 * the expiry is nested inside an `auth` parameter, not a query parameter of its own.
 */
const signed = (id, secondsFromNow) =>
  `https://cdn.medal.tv/mediac/${id}.mp4?auth=exp=${Math.floor(Date.now() / 1000 + secondsFromNow)}~data=x~hmac=y`;

/** Stubs the clip page so `realVideoUrl` answers without the network, and counts the fetches. */
function stubClipPage(url) {
  const original = globalThis.fetch;
  const asked = [];
  globalThis.fetch = async (target) => {
    asked.push(String(target));
    return new Response(
      `<script type="application/ld+json">${JSON.stringify({
        "@type": "VideoObject",
        contentUrl: url,
      })}</script>`,
      { status: 200 }
    );
  };
  return { asked, restore: () => (globalThis.fetch = original) };
}

test("a resolved clip is answered from the cache on the second lookup", async () => {
  clearUrlCache();
  const url = signed("abc", 3600);
  const { asked, restore } = stubClipPage(url);
  try {
    assert.equal(await realVideoUrl("abc", { preferRedirect: false }), url);
    assert.equal(await realVideoUrl("abc", { preferRedirect: false }), url);
    // One page fetch, not two: this is the whole point of the cache.
    assert.equal(asked.length, 1);
  } finally {
    restore();
  }
});

test("useCache: false pays for the page again", async () => {
  clearUrlCache();
  const url = signed("abc", 3600);
  const { asked, restore } = stubClipPage(url);
  try {
    await realVideoUrl("abc", { preferRedirect: false });
    // A download that failed wants a different url, so the retry must not get the cached one.
    assert.equal(await realVideoUrl("abc", { preferRedirect: false, useCache: false }), url);
    assert.equal(asked.length, 2);
  } finally {
    restore();
  }
});

test("an entry is dropped once its own signature has run out", async () => {
  clearUrlCache();
  // Already expired, so nothing is remembered and the second lookup pays again.
  const { asked, restore } = stubClipPage(signed("abc", -10));
  try {
    await realVideoUrl("abc", { preferRedirect: false });
    await realVideoUrl("abc", { preferRedirect: false });
    assert.equal(asked.length, 2);
  } finally {
    restore();
  }
});

test("an unsigned url is never cached", async () => {
  clearUrlCache();
  const { asked, restore } = stubClipPage("https://cdn.medal.tv/mediac/abc.mp4");
  try {
    await realVideoUrl("abc", { preferRedirect: false });
    await realVideoUrl("abc", { preferRedirect: false });
    assert.equal(asked.length, 2);
  } finally {
    restore();
  }
});

test("a clip Medal wouldn't give a url for is retried, not remembered", async () => {
  clearUrlCache();
  const { asked, restore } = stubClipPage("");
  try {
    assert.equal(await realVideoUrl("abc", { preferRedirect: false }), "");
    assert.equal(await realVideoUrl("abc", { preferRedirect: false }), "");
    assert.equal(asked.length, 2);
  } finally {
    restore();
  }
});
