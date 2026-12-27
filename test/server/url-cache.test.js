import { test } from "node:test";
import assert from "node:assert/strict";

import { clearUrlCache, resolveVideoUrlOnce } from "../../src/medal/url-cache.js";
import { realVideoUrl, clipPageUrl } from "../../src/medal/clip-url.js";

/**
 * A signed url whose deadline is `seconds` from now, shaped like the ones Medal actually sends:
 * the expiry is nested inside an `auth` parameter, not a query parameter of its own.
 */
const signed = (id, secondsFromNow) =>
  `https://cdn.medal.tv/mediac/${id}.mp4?auth=exp=${Math.floor(Date.now() / 1000 + secondsFromNow)}~data=x~hmac=y`;

/**
 * Stubs the clip page so `realVideoUrl` answers without the network, and counts the fetches.
 * `delayMs` holds the answer open, which is what makes two callers overlap in time.
 */
function stubClipPage(url, { delayMs = 0 } = {}) {
  const original = globalThis.fetch;
  const asked = [];
  globalThis.fetch = async (target) => {
    asked.push(String(target));
    if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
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

test("two callers resolving the same clip at once pay for one page", async () => {
  clearUrlCache();
  const url = signed("abc", 3600);
  const { asked, restore } = stubClipPage(url, { delayMs: 20 });
  try {
    // Both start before either page has come back, which is the case the cache can't help with:
    // nothing is written until a page lands, so without in-flight sharing each buys its own.
    const [a, b] = await Promise.all([
      realVideoUrl("abc", { preferRedirect: false }),
      realVideoUrl("abc", { preferRedirect: false }),
    ]);
    assert.equal(a, url);
    assert.equal(b, url);
    assert.equal(asked.length, 1);
  } finally {
    restore();
  }
});

test("cancelling the first best-effort caller does not cancel the shared lookup", async () => {
  clearUrlCache();
  const url = signed("shared-best-effort", 3600);
  const { asked, restore } = stubClipPage(url, { delayMs: 20 });
  const controller = new AbortController();
  try {
    const first = realVideoUrl("shared-best-effort", { preferRedirect: false, signal: controller.signal });
    const second = realVideoUrl("shared-best-effort", { preferRedirect: false });
    controller.abort();
    assert.equal(await first, "");
    assert.equal(await second, url);
    assert.equal(asked.length, 1, "the surviving caller must reuse the original request");
  } finally {
    restore();
  }
});

test("a download retry still pays for its own page while another resolution is in flight", async () => {
  clearUrlCache();
  const url = signed("abc", 3600);
  const { asked, restore } = stubClipPage(url, { delayMs: 20 });
  try {
    const first = realVideoUrl("abc", { preferRedirect: false });
    // The retry wants a *different* url, so it must not be handed the one in flight.
    const retry = realVideoUrl("abc", { preferRedirect: false, useCache: false });
    assert.equal(await first, url);
    assert.equal(await retry, url);
    assert.equal(asked.length, 2);
  } finally {
    restore();
  }
});

test("the link walk joins a page already being fetched for the same clip", async () => {
  clearUrlCache();
  const url = signed("abc", 3600);
  const { asked, restore } = stubClipPage(url, { delayMs: 20 });
  try {
    // The walk and a one-off lookup overlap: the link job and a download retry walk the same
    // rate-limited page, so the second of them should ride along for free.
    const [a, b] = await Promise.all([
      realVideoUrl("abc", { preferRedirect: false }),
      clipPageUrl("abc"),
    ]);
    assert.equal(a, url);
    assert.equal(b, url);
    assert.equal(asked.length, 1);
  } finally {
    restore();
  }
});

test("a shared resolution is dropped once it settles, in both directions", async () => {
  clearUrlCache();
  let asked = 0;
  let failNext = true;

  const run = () =>
    resolveVideoUrlOnce("abc", async () => {
      asked += 1;
      if (failNext) throw new Error("medal unreachable");
      return "url";
    });

  const [a, b] = await Promise.all([run(), run()]);
  // Both joiners see the same failure — they were waiting on the same one request — and it arrives
  // as a value, never a rejection, so neither caller can be handed the other's error policy.
  assert.deepEqual(a, { error: new Error("medal unreachable") });
  assert.deepEqual(b, { error: new Error("medal unreachable") });
  assert.equal(asked, 1);

  // And the failure was not remembered: the next caller asks again, and succeeds.
  failNext = false;
  assert.deepEqual(await run(), { url: "url" });
  assert.equal(asked, 2);

  // A success is dropped too, so a later caller re-runs rather than holding the answer hostage —
  // remembering it is the cache's job, and it expires on the url's own deadline.
  assert.deepEqual(await run(), { url: "url" });
  assert.equal(asked, 3);
});

/**
 * The two callers read a failed page differently and both are right: `clipPageUrl` must be able to
 * tell "Medal refused" (`""`) from "nobody answered" (a throw), while `realVideoUrl` treats both as
 * `""`. Sharing one *rejected* promise would let whoever started the request decide for the other.
 *
 * The page answers and then its body dies, which is a "nobody answered" that costs one request: a
 * `fetch` that threw would be retried four times first, and this test is about the sharing, not
 * about the retry ladder.
 */
function stubFailingClipPage() {
  const original = globalThis.fetch;
  const asked = [];
  globalThis.fetch = async (target) => {
    asked.push(String(target));
    return new Response(
      new ReadableStream({
        start(controller) {
          controller.error(new Error("socket hang up"));
        },
      }),
      { status: 200 }
    );
  };
  return { asked, restore: () => (globalThis.fetch = original) };
}

test("a walk that starts a page still throws for the walk when a one-off lookup joins it", async () => {
  clearUrlCache();
  const { asked, restore } = stubFailingClipPage();
  try {
    // The walk owns the request; the best-effort lookup joins it.
    const walk = clipPageUrl("abc").then(
      () => "resolved",
      () => "threw"
    );
    const lookup = await realVideoUrl("abc", { preferRedirect: false });

    // Right answer for the walk: nobody answered, so the clip stays worth chasing.
    assert.equal(await walk, "threw");
    // And the lookup stays best-effort: one clip missing, not a failed request.
    assert.equal(lookup, "");
    assert.equal(asked.length, 1, "the two callers still paid for one page");
  } finally {
    restore();
  }
});

test("a one-off lookup that starts a page doesn't make the walk report a refusal", async () => {
  clearUrlCache();
  const { asked, restore } = stubFailingClipPage();
  try {
    const lookup = realVideoUrl("abc", { preferRedirect: false });
    const walk = clipPageUrl("abc").then(
      () => "resolved",
      () => "threw"
    );

    assert.equal(await lookup, "");
    // The walk must see "nobody answered", not the `""` that means "Medal refused" — a refusal is
    // stamped onto the card and stops the walk asking again for a day.
    assert.equal(await walk, "threw");
    assert.equal(asked.length, 1);
  } finally {
    restore();
  }
});
