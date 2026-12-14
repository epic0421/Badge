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
