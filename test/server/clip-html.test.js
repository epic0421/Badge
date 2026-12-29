import { test } from "node:test";
import assert from "node:assert/strict";

import { fromJsonLd, extractClip } from "../../src/medal/clip-html.js";

const REAL = "https://cdn.medal.tv/mediac/1bbbbbbbbbbbbb.mp4?auth=exp=1~hmac=abc";

/** Wraps a JSON-LD block the way a clip page does. */
const page = (video) =>
  `<html><head></head><body><script type="application/ld+json">${JSON.stringify(video)}</script></body></html>`;

test("fromJsonLd reads an ordinary clip page", () => {
  const clip = fromJsonLd(
    page({
      "@type": "VideoObject",
      name: "Best clip",
      author: { "@type": "Person", name: "exampleuser" },
      keywords: ["Valorant", "clutch"],
      uploadDate: "2024-05-01T12:00:00.000Z",
      contentUrl: REAL,
      thumbnailUrl: { url: "https://cdn.medal.tv/t.jpg" },
    }),
  );

  assert.equal(clip.username, "exampleuser");
  assert.equal(clip.title, "Best clip");
  assert.equal(clip.game, "Valorant");
  assert.equal(clip.url, REAL);
  assert.equal(clip.thumbnail, "https://cdn.medal.tv/t.jpg");
});

test("a clip page listing several renditions still yields one url string", () => {
  // JSON-LD allows contentUrl (and its siblings) as either a scalar or an array. Left as an
  // array it passed every `clip.url` truthiness check downstream and then reached the CDN as a
  // non-string, so the clip failed with an unparseable-url error instead of downloading.
  const clip = fromJsonLd(
    page({
      "@type": "VideoObject",
      name: "Multi",
      author: [{ "@type": "Person", name: "exampleuser" }],
      contentUrl: [REAL, "https://cdn.medal.tv/mediac/other.mp4?auth=x"],
      thumbnailUrl: [{ url: "https://cdn.medal.tv/t.jpg" }],
    }),
  );

  assert.equal(typeof clip.url, "string", "url must be a string, not an array");
  assert.equal(clip.url, REAL);
  assert.equal(clip.username, "exampleuser");
  assert.equal(clip.thumbnail, "https://cdn.medal.tv/t.jpg");
});

test("a rendition list that only holds Medal's stand-in is no answer", async () => {
  // extractClip takes the first strategy that produces a url; a non-string must not count as one,
  // or the meta-tag fallback would never get its turn.
  const clip = await extractClip(
    page({ "@type": "VideoObject", name: "x", contentUrl: [{ href: "not a url" }] }),
  );
  assert.equal(clip, null);
});

test("a meta-tag title decodes the entities a framework writes", async () => {
  // React escapes an apostrophe as `&#x27;`, so a title like "Player's clutch" arrived at the queue
  // with the entity showing. The named forms are what a hand-written tag uses, so both are needed.
  const html = `<html><head>
    <meta property="og:video:secure_url" content="${REAL}">
    <meta property="og:title" content="Player&#39;s clutch &amp; 200&#x27;s &quot;wow&quot;">
  </head><body></body></html>`;
  const clip = await extractClip(html);
  assert.equal(clip.title, "Player's clutch & 200's \"wow\"");
});

test("an escaped ampersand doesn't re-escape the text after it", async () => {
  // `&amp;#39;` is an escaped ampersand followed by literal characters, and has to stay that way.
  // Decoding `&amp;` last — which is what the old chain did — turned it into a bare apostrophe.
  const html = `<html><head>
    <meta property="og:video:secure_url" content="${REAL}">
    <meta property="og:title" content="literal &amp;#39; stays">
  </head><body></body></html>`;
  const clip = await extractClip(html);
  assert.equal(clip.title, "literal &#39; stays");
});

test("a meta title preserves apostrophes and greater-than signs in either attribute order", async () => {
  for (const meta of [
    `<meta property="og:title" content="Player's clutch > the rest">`,
    `<meta content="Player's clutch > the rest" property="og:title">`,
  ]) {
    const clip = await extractClip(`<meta property="og:video:secure_url" content="${REAL}">${meta}`);
    assert.equal(clip.title, "Player's clutch > the rest");
  }
});

test("a meta redirect to a non-OK CDN response is not an answer", async () => {
  const original = globalThis.fetch;
  const real = "https://cdn.medal.tv/mediac/abc.mp4?auth=exp=9999999999~hmac=abc";
  globalThis.fetch = async (url) => {
    if (String(url) === "https://medal.tv/redirect/abc") {
      return new Response(null, { status: 302, headers: { location: real } });
    }
    return new Response("not found", { status: 404 });
  };
  try {
    assert.equal(await extractClip(metaPage("https://medal.tv/redirect/abc")), null);
  } finally {
    globalThis.fetch = original;
  }
});

test("an og:video that redirects off the Medal hosts is never fetched", async () => {
  // `og:video` is text from a page, so it isn't trusted: without a per-hop check, a hostile or
  // compromised clip page could name any host and Badge would fetch from it and follow its redirects
  // anywhere. docs/security.md promises that never happens.
  const original = globalThis.fetch;
  const asked = [];
  globalThis.fetch = async (url) => {
    asked.push(String(url));
    return new Response(null, { status: 302, headers: { location: "https://evil.example/clip.mp4" } });
  };
  try {
    const clip = await extractClip(metaPage("https://medal.tv/redirect/abc"));
    assert.equal(clip, null, "a walk that never lands on the CDN is no answer");
    // The medal.tv hop is allowed and is made; what must never happen is the walk continuing onto
    // the host the page named.
    assert.ok(
      !asked.some((url) => url.includes("evil.example")),
      `the off-host hop was fetched: ${asked.join(" ")}`,
    );
  } finally {
    globalThis.fetch = original;
  }
});

test("a plain-http or odd-port og:video is not fetched", async () => {
  // `cdn.medal.tv:4443` and `http://cdn.medal.tv` both have a familiar hostname and are neither the
  // CDN nor fetchable safely — plain http is spoofable on the way there.
  const original = globalThis.fetch;
  const asked = [];
  globalThis.fetch = async (url) => {
    asked.push(String(url));
    return new Response(null, { status: 200 });
  };
  try {
    for (const raw of ["http://cdn.medal.tv/a.mp4", "https://cdn.medal.tv:4443/a.mp4", "https://medal.tv.evil.test/a"]) {
      const clip = await extractClip(metaPage(raw));
      assert.equal(clip, null, `${raw} was accepted`);
    }
    assert.deepEqual(asked, [], `something off-host was fetched: ${asked.join(" ")}`);
  } finally {
    globalThis.fetch = original;
  }
});

test("an og:video that walks through medal.tv to the CDN is followed", async () => {
  // The normal case, which the check above must not break: Medal's own redirect endpoint is a
  // medal.tv url, and only the file at the end of it is on the CDN.
  const original = globalThis.fetch;
  const asked = [];
  globalThis.fetch = async (url) => {
    asked.push(String(url));
    if (String(url) === "https://medal.tv/redirect/abc") {
      return new Response(null, { status: 302, headers: { location: REAL } });
    }
    return new Response("bytes", { status: 200 });
  };
  try {
    const clip = await extractClip(metaPage("https://medal.tv/redirect/abc"));
    assert.equal(clip.url, REAL);
    assert.equal(asked.length, 2, "the page hop and the CDN hop, no more");
  } finally {
    globalThis.fetch = original;
  }
});

const metaPage = (video) =>
  `<html><head><meta property="og:video:secure_url" content="${video}"><meta property="og:title" content="t"></head><body></body></html>`;

test("meta-tag stand-in and share URLs are not answers or fetched", async () => {
  const original = globalThis.fetch;
  const asked = [];
  globalThis.fetch = async (url) => {
    asked.push(String(url));
    return new Response("bytes", { status: 200 });
  };
  try {
    for (const raw of [
      "https://cdn.medal.tv/assets/video/privacy-protected-guest.mp4",
      "https://cdn.medal.tv/ugcc/content-social/share.mp4",
    ]) {
      assert.equal(await extractClip(metaPage(raw)), null, `${raw} was accepted`);
    }
    assert.deepEqual(asked, [], "an unusable CDN URL must not be fetched");
  } finally {
    globalThis.fetch = original;
  }
});

test("a meta redirect to a stand-in is not fetched", async () => {
  const original = globalThis.fetch;
  const asked = [];
  const standIn = "https://cdn.medal.tv/assets/video/privacy-protected-guest.mp4";
  globalThis.fetch = async (url) => {
    asked.push(String(url));
    if (String(url) === "https://medal.tv/redirect/abc") {
      return new Response(null, { status: 302, headers: { location: standIn } });
    }
    return new Response("bytes", { status: 200 });
  };
  try {
    assert.equal(await extractClip(metaPage("https://medal.tv/redirect/abc")), null);
    assert.deepEqual(asked, ["https://medal.tv/redirect/abc"], "the stand-in target must not be fetched");
  } finally {
    globalThis.fetch = original;
  }
});

test("a broken numeric entity is left as written rather than losing the clip", async () => {
  // A lone surrogate or an out-of-range code point would throw inside `String.fromCodePoint`, and
  // `extractClip` swallows the throw — so the whole page strategy would fail over a bad title.
  const html = `<html><head>
    <meta property="og:video:secure_url" content="${REAL}">
    <meta property="og:title" content="bad &#xD800; and &#x110000; here">
  </head><body></body></html>`;
  const clip = await extractClip(html);
  assert.equal(clip.title, "bad &#xD800; and &#x110000; here");
});

test("an entity naming an inherited property is left as written", async () => {
  // The named-entity table is a plain object, so a bare index finds the prototype chain as well:
  // `&constructor;` in a title decoded to `Object`'s constructor, and the clip was filed under
  // "function Object() { [native code] }". `constructor` is the only reachable one — the lookup
  // lowercases first, so `&toString;` misses — but a page that emitted a raw one would still name a
  // clip after a function. An unknown entity is left exactly as it arrived, as everywhere else here.
  const html = `<html><head>
    <meta property="og:video:secure_url" content="${REAL}">
    <meta property="og:title" content="a &constructor; and a &toString; in the title">
  </head><body></body></html>`;
  const clip = await extractClip(html);
  assert.equal(clip.title, "a &constructor; and a &toString; in the title");
});
