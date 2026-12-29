import { test } from "node:test";
import assert from "node:assert/strict";

import {
  clipIdFrom,
  clipKey,
  canonicalClipUrl,
  isMedalLink,
  isMedalFetchUrl,
  isCdnUrl,
  isStandInUrl,
  isUsableVideoUrl,
  looksLikeMedalLink,
  medalPageUrl,
  profileNameFrom,
  separateMedalLinks,
  stripTracking,
} from "../../shared/medal-links.js";

/** Splits the way parseLinks does, so the tests read as the list of links a paste produces. */
function separate(text) {
  return separateMedalLinks(text)
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

test("clipIdFrom finds the id wherever 'clips' appears", () => {
  assert.equal(clipIdFrom("https://medal.tv/clips/abc123"), "abc123");
  assert.equal(clipIdFrom("https://medal.tv/games/minecraft/clips/abc123"), "abc123");
  assert.equal(clipIdFrom("https://medal.tv/clips/abc123/embed"), "abc123");
  assert.equal(clipIdFrom("https://medal.tv/clips/abc123?utm_source=x"), "abc123");
  assert.equal(clipIdFrom("https://medal.tv/u/someone"), "");
});

test("clipKey treats every spelling of a clip as one clip", () => {
  const forms = [
    "https://medal.tv/clips/abc123",
    "https://medal.tv/clips/abc123/",
    "https://medal.tv/games/fps/clips/abc123",
    "https://medal.tv/clips/abc123/embed",
    "https://medal.tv/clips/abc123?utm_source=share#t=10",
  ];
  const keys = new Set(forms.map(clipKey));
  assert.deepEqual([...keys], ["clip:abc123"]);
});

test("clipKey still dedups links that carry no clip id", () => {
  assert.equal(clipKey("https://medal.tv/u/foo"), "u/foo");
  assert.equal(clipKey("https://medal.tv/u/foo?x=1"), "u/foo");
  assert.notEqual(clipKey("https://medal.tv/u/foo"), clipKey("https://medal.tv/u/bar"));
});

test("profileNameFrom handles trailing paths, slashes and locales", () => {
  // These two used to throw client-side: the loose regex matched but the anchored one didn't,
  // and the browser version never fell back the way the server's did.
  assert.equal(profileNameFrom("https://medal.tv/u/foo/bar"), "foo");
  assert.equal(profileNameFrom("https://medal.tv/u/foo/"), "foo");
  assert.equal(profileNameFrom("https://medal.tv/en/u/exampleuser"), "exampleuser");
  assert.equal(profileNameFrom("https://medal.tv/zh-Hans/u/exampleuser"), "exampleuser");
  assert.equal(profileNameFrom("https://medal.tv/u/Jo%C3%A3o"), "João");
  assert.equal(profileNameFrom("https://medal.tv/clips/abc"), "");
  assert.equal(profileNameFrom("https://medal.tv/u/"), "");
});

test("profileNameFrom survives a broken percent-escape", () => {
  assert.equal(profileNameFrom("https://medal.tv/u/100%"), "100%");
});

test("stripTracking removes query and fragment but keeps the path", () => {
  assert.equal(stripTracking("https://medal.tv/clips/abc?utm_source=x#y"), "https://medal.tv/clips/abc");
  assert.equal(stripTracking("https://medal.tv/games/fps/clips/abc"), "https://medal.tv/games/fps/clips/abc");
});

test("canonicalClipUrl trims everything after the clip id", () => {
  assert.equal(canonicalClipUrl("https://medal.tv/games/x/clips/abc/whatever?y=1"), "https://medal.tv/games/x/clips/abc");
  assert.equal(canonicalClipUrl("https://medal.tv/clips/abc"), "https://medal.tv/clips/abc");
  // No clip id: best effort is the path with tracking noise removed.
  assert.equal(canonicalClipUrl("https://medal.tv/u/foo?x=1"), "https://medal.tv/u/foo");
});

test("isMedalLink rejects cdn urls and non-links", () => {
  assert.equal(isMedalLink("https://medal.tv/clips/abc"), true);
  assert.equal(isMedalLink("https://cdn.medal.tv/v.mp4"), false);
  assert.equal(isMedalLink("http://medal.tv/clips/abc"), false);
  assert.equal(isMedalLink("medal.tv/clips/abc"), false);
  assert.equal(isMedalLink("https://medal.tv"), false);
  assert.equal(isMedalLink(null), false);
  assert.equal(isMedalLink(undefined), false);
});

test("looksLikeMedalLink forgives a missing scheme and a shouted host", () => {
  assert.equal(looksLikeMedalLink("https://medal.tv/clips/abc"), true);
  assert.equal(looksLikeMedalLink("http://medal.tv/clips/abc"), true);
  assert.equal(looksLikeMedalLink("medal.tv/clips/abc"), true);
  assert.equal(looksLikeMedalLink("https://MEDAL.TV/u/ExampleUser"), true);
  assert.equal(looksLikeMedalLink("www.medal.tv/clips/abc"), true);

  // The things `isMedalLink` refuses for a *reason* stay refused: another host, Medal's CDN, and a
  // host that merely ends in medal.tv.
  assert.equal(looksLikeMedalLink("https://evil.com/clips/abc"), false);
  assert.equal(looksLikeMedalLink("https://cdn.medal.tv/v.mp4"), false);
  assert.equal(looksLikeMedalLink("https://notmedal.tv/clips/abc"), false);
  assert.equal(looksLikeMedalLink("https://sub.medal.tv/clips/abc"), false);
  assert.equal(looksLikeMedalLink("http://169.254.169.254/latest"), false);
  assert.equal(looksLikeMedalLink("https://medal.tv"), false);
  assert.equal(looksLikeMedalLink(""), false);
  assert.equal(looksLikeMedalLink(null), false);
  assert.equal(looksLikeMedalLink(undefined), false);
});

test("medalPageUrl refuses anything that could escape an href", () => {
  assert.equal(medalPageUrl("https://medal.tv/clips/abc"), "https://medal.tv/clips/abc");
  assert.equal(medalPageUrl("javascript:alert(1)"), "");
  assert.equal(medalPageUrl("https://evil.test/clips/abc"), "");
  assert.equal(medalPageUrl("https://medal.tv.evil.test/clips/abc"), "");
  assert.equal(medalPageUrl("https://medal.tv/clips/abc\nReferer: x"), "");
  assert.equal(medalPageUrl("https://medal.tv/clips/abc\" onclick=\"x"), "");
  // A userinfo prefix would send the browser somewhere else entirely.
  assert.equal(medalPageUrl("https://medal.tv@evil.test/"), "");
  assert.equal(medalPageUrl(null), "");
  assert.equal(medalPageUrl(42), "");
});

test("isCdnUrl only accepts Medal's CDN host", () => {
  assert.equal(isCdnUrl("https://cdn.medal.tv/a/b.mp4"), true);
  assert.equal(isCdnUrl("https://cdn.medal.tv.evil.test/a.mp4"), false);
  assert.equal(isCdnUrl("https://evil.test/cdn.medal.tv"), false);
  assert.equal(isCdnUrl("not a url"), false);
});

test("isStandInUrl spots Medal's stand-in file and nothing else", () => {
  assert.equal(
    isStandInUrl("https://cdn.medal.tv/assets/video/privacy-protected-guest-1080p.90f87c48.mp4?auth=x"),
    true
  );
  assert.equal(isStandInUrl("https://cdn.medal.tv/mediac/1bbbbbbbbbbbbb.mp4?auth=x"), false);
  assert.equal(isStandInUrl("https://cdn.medal.tv/ugcc/content-social/abc.mp4"), false);
  assert.equal(isStandInUrl(""), false);
  assert.equal(isStandInUrl(undefined), false);
  assert.equal(isStandInUrl(null), false);
  assert.equal(isStandInUrl("https://cdn.medal.tv/assets/Privacy-Protected-guest.mp4"), true);
  assert.equal(isStandInUrl("https://cdn.medal.tv/assets/privacy%2Dprotected-guest.mp4"), true);
  assert.equal(isUsableVideoUrl("https://cdn.medal.tv/ugcc/CONTENT-SOCIAL/abc.mp4"), false);
});

test("separateMedalLinks splits links pasted with no separator between them", () => {
  assert.deepEqual(separate("https://medal.tv/clips/abchttps://medal.tv/clips/def"), [
    "https://medal.tv/clips/abc",
    "https://medal.tv/clips/def",
  ]);
  // Bare (scheme-less) and www. forms are recognised too.
  assert.deepEqual(separate("medal.tv/clips/abc\nwww.medal.tv/clips/def"), [
    "https://medal.tv/clips/abc",
    "https://medal.tv/clips/def",
  ]);
});

test("separateMedalLinks does not split a different host that ends in medal.tv", () => {
  // Regression: "notmedal.tv" used to be cut at the "medal.tv" inside it, producing a bogus
  // "https://medal.tv/clips/x" clip (which the server then happily fetched) plus junk.
  for (const host of ["notmedal.tv", "sub.medal.tv", "my-medal.tv", "xmedal.tv"]) {
    assert.deepEqual(separate(`https://${host}/clips/abc`), [`https://${host}/clips/abc`], host);
  }
  // A host that merely *starts* with medal.tv was already safe; keep it that way.
  assert.deepEqual(separate("https://medal.tv.evil.test/clips/abc"), ["https://medal.tv.evil.test/clips/abc"]);
});

test("separateMedalLinks rewrites a host in any case", () => {
  // Regression: this rewrite is the only thing that turns a bare host into a link `parseLinks` will
  // accept, and it was case-sensitive. "HTTPS://MEDAL.TV/clips/abc" came back untouched, failed the
  // strict link test and was dropped — while the server, which matches the host with `/i`, accepted it.
  assert.deepEqual(separate("HTTPS://MEDAL.TV/clips/abc"), ["https://medal.tv/clips/abc"]);
  assert.deepEqual(separate("Medal.Tv/clips/abc"), ["https://medal.tv/clips/abc"]);
  assert.deepEqual(separate("WWW.MEDAL.TV/clips/abc"), ["https://medal.tv/clips/abc"]);
  // The lookbehind still guards a different host, whatever its case.
  assert.deepEqual(separate("https://NOTMEDAL.TV/clips/abc"), ["https://NOTMEDAL.TV/clips/abc"]);
});

test("Medal URL allow-lists reject other ports and embedded credentials", () => {
  assert.equal(medalPageUrl("https://medal.tv:444/clips/abc"), "");
  assert.equal(medalPageUrl("https://user@medal.tv/clips/abc"), "");
  assert.equal(isMedalFetchUrl("https://medal.tv:444/api/content/abc"), false);
  assert.equal(isMedalFetchUrl("https://user@cdn.medal.tv/a.mp4"), false);
  assert.equal(isUsableVideoUrl("https://user@cdn.medal.tv/a.mp4"), false);
  assert.equal(isUsableVideoUrl("https://cdn.medal.tv:444/a.mp4"), false);
});
