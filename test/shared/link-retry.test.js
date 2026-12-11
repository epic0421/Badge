import { test } from "node:test";
import assert from "node:assert/strict";

import { LINK_RETRY_AFTER_MS, linkIsChasable } from "../../shared/link-retry.js";

// One clip's link costs a whole clip page (~285 KB) to obtain, so "Medal wouldn't give me this one"
// is an expensive verdict — expensive enough to remember, but not always permanent. This is the rule
// both ends consult: the walk before it spends a page, the page before it hands the walk a list.
//
// `now` is a parameter for exactly these cases — a day is not something a test can wait for.

const DAY = LINK_RETRY_AFTER_MS;
const at = (offsetMs) => new Date(Date.parse("2026-03-01T12:00:00.000Z") + offsetMs).toISOString();
const then = (offsetMs) => Date.parse("2026-03-01T12:00:00.000Z") + offsetMs;

test("a clip with a url needs nothing", () => {
  assert.equal(linkIsChasable({ url: "https://cdn.medal.tv/a.mp4" }), false);
  // Even beside a stale refusal: a url is the better answer, and the card is not waiting on anything.
  assert.equal(linkIsChasable({ url: "https://cdn.medal.tv/a.mp4", linkFailed: true, linkFailedAt: at(0) }), false);
});

test("a clip that has never been refused is owed a lookup", () => {
  assert.equal(linkIsChasable({}), true);
  assert.equal(linkIsChasable({ url: "", linkFailed: false }), true);
});

test("a refusal inside the wait is not worth another page", () => {
  assert.equal(linkIsChasable({ linkFailed: true, linkFailedAt: at(0) }, then(0)), false, "the moment it was refused");
  assert.equal(linkIsChasable({ linkFailed: true, linkFailedAt: at(0) }, then(DAY - 1)), false, "a minute short");
  assert.equal(linkIsChasable({ linkFailed: true, linkFailedAt: at(0) }, then(DAY / 2)), false, "halfway through");
});

test("a refusal ages out of the wait", () => {
  assert.equal(linkIsChasable({ linkFailed: true, linkFailedAt: at(0) }, then(DAY)), true, "exactly the wait");
  assert.equal(linkIsChasable({ linkFailed: true, linkFailedAt: at(0) }, then(DAY + 1000)), true, "past it");
});

test("a refusal with no time on it gets one free re-attempt", () => {
  // The only safe reading. The alternative is that a card written before the time was recorded — or
  // one whose stamp never reached the disk — is refused forever, with nothing the user can do about
  // it. One page is a cheap price for not being able to get stuck like that.
  assert.equal(linkIsChasable({ linkFailed: true }), true);
  assert.equal(linkIsChasable({ linkFailed: true, linkFailedAt: "" }), true);
  assert.equal(linkIsChasable({ linkFailed: true, linkFailedAt: "not a date" }), true);
});

test("a future timestamp is treated as fresh, not as a permanent refusal", () => {
  // A clock that jumped backwards (a container rebuilt with a stale image, a laptop whose timezone
  // changed) must not freeze a clip out of ever being looked up again.
  assert.equal(linkIsChasable({ linkFailed: true, linkFailedAt: at(DAY * 2) }, then(0)), true);
});

test("the wait is a day", () => {
  // Long enough that a reload, a second tab and a whole afternoon of browsing never re-pay for the
  // same refusal; short enough that a clip that was only briefly broken is picked up the next day
  // without the user doing anything.
  assert.equal(DAY, 24 * 60 * 60_000);
});
