import { test } from "node:test";
import assert from "node:assert/strict";

import { toClip } from "../../src/medal/records.js";

const REAL = "https://cdn.medal.tv/mediac/1bbbbbbbbbbbbb.mp4?auth=exp=1~hmac=abc";
const STAND_IN = "https://cdn.medal.tv/assets/video/privacy-protected-guest-1080p.mp4";

test("a disguised clip is handed over without a url, marked needsUrl", () => {
  const clip = toClip({
    poster: { displayName: "TestUser" },
    contentTitle: "lag",
    category: { categoryName: "Rocket League" },
    created: "2026-12-05T03:09:22.336Z",
    contentUrl: STAND_IN,
    requireLogin: true,
    contentShareUrl: "https://medal.tv/clips/abc",
    thumbnailUrl: "https://cdn.medal.tv/t.jpg",
  });

  assert.equal(clip.url, "");
  assert.equal(clip.needsUrl, true);
  // Everything the user needs to recognise the clip still arrives immediately — that's the point.
  assert.equal(clip.title, "lag");
  assert.equal(clip.link, "https://medal.tv/clips/abc");
});

test("an ordinary clip keeps its url and is not marked", () => {
  const clip = toClip({
    poster: { displayName: "TestUser" },
    contentUrl: REAL,
    contentShareUrl: "https://medal.tv/games/valorant/clips/abc",
  });

  assert.equal(clip.url, REAL);
  assert.equal(clip.needsUrl, undefined);
});

test("a disguised clip with no share url still gets a usable link", () => {
  // The share url is absent on exactly the clips we now keep, so without the fallback the
  // browser would have nothing to key dedup or its "open on Medal" link on.
  const clip = toClip({ contentId: "1aaaaaaaaaaaaa", requireLogin: true });
  assert.equal(clip.link, "https://medal.tv/clips/1aaaaaaaaaaaaa");
});
