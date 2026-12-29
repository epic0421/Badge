import { test } from "node:test";
import assert from "node:assert/strict";

import { toClip, isoDate } from "../../src/medal/records.js";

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

test("an off-host share url falls back to a canonical Medal clip link", () => {
  const clip = toClip({
    contentId: "abc",
    contentShareUrl: "https://evil.example/clips/abc",
    contentUrl: REAL,
  });
  assert.equal(clip.link, "https://medal.tv/clips/abc");
});

test("a disguised clip with no share url still gets a usable link", () => {
  // The share url is absent on exactly the clips we now keep, so without the fallback the
  // browser would have nothing to key dedup or its "open on Medal" link on.
  const clip = toClip({ contentId: "1aaaaaaaaaaaaa", requireLogin: true });
  assert.equal(clip.link, "https://medal.tv/clips/1aaaaaaaaaaaaa");
});

test("a created Medal sends as a readable date becomes an ISO string", () => {
  // Both shapes Medal has been seen to use: a JS timestamp in milliseconds, and an ISO string.
  assert.equal(isoDate(1_700_000_000_000), "2023-11-14T22:13:20.000Z");
  assert.equal(isoDate("2026-12-05T03:09:22.336Z"), "2026-12-05T03:09:22.336Z");
  assert.equal(isoDate(null), "");
  assert.equal(isoDate(""), "");
});

test("a created Medal can't be read costs the clip its date, not the whole profile", () => {
  // `new Date(x).toISOString()` throws RangeError on all of these, and the throw escapes through
  // `onPage` in ../profile.js — which sits outside the walk's error handling — so one bad record
  // discards every clip already fetched and reports "Couldn't reach Medal".
  for (const bad of ["1700000000", "2024-13-45", "invalid", 1e20, {}, []]) {
    assert.equal(isoDate(bad), "", `${JSON.stringify(bad) ?? String(bad)} is not a date`);
  }

  const clip = toClip({
    poster: { displayName: "TestUser" },
    contentTitle: "lag",
    contentUrl: REAL,
    contentShareUrl: "https://medal.tv/clips/abc",
    created: "1700000000",
  });
  // The clip itself still arrives: a name with no date is a date placeholder, not a lost clip.
  assert.equal(clip.date, "");
  assert.equal(clip.title, "lag");
  assert.equal(clip.url, REAL);
});
