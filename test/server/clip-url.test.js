import { test } from "node:test";
import assert from "node:assert/strict";

import { isUsableVideoUrl } from "../../src/medal/clip-url.js";

test("isUsableVideoUrl accepts a real clip file on the CDN", () => {
  assert.equal(isUsableVideoUrl("https://cdn.medal.tv/mediac/1QLxRlWt5E64o4.mp4?auth=x"), true);
  // Originals don't only live under /mediac/.
  assert.equal(isUsableVideoUrl("https://cdn.medal.tv/mediap/abc.mp4?auth=x"), true);
  assert.equal(isUsableVideoUrl("https://cdn.medal.tv/source/129050/abc.mp4?auth=x"), true);
});

test("isUsableVideoUrl refuses Medal's stand-in", () => {
  assert.equal(isUsableVideoUrl("https://cdn.medal.tv/assets/video/privacy-protected-guest-1080p.mp4"), false);
});

test("isUsableVideoUrl refuses Medal's share re-encode", () => {
  assert.equal(isUsableVideoUrl("https://cdn.medal.tv/ugcc/content-social/hFLQHlUbV0ty.mp4?auth=x"), false);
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
