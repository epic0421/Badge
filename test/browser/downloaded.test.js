import { test } from "node:test";
import assert from "node:assert/strict";

import { isDownloaded, downloadable, skipDownloaded, setSkipDownloaded } from "../../public/js/app/downloaded.js";

// The whole feature turns on two questions: is this clip already saved, and should the page offer it
// again? Both are answered here, away from the DOM, so the default (skip on) and the storage
// round-trip can be pinned without a browser.

/** A tiny stand-in for localStorage, so the preference is exercised without web storage. */
function fakeStorage(initial = {}) {
  const data = new Map(Object.entries(initial));
  return {
    getItem: (k) => (data.has(k) ? data.get(k) : null),
    setItem: (k, v) => data.set(k, v),
    _dump: () => Object.fromEntries(data),
  };
}

const clip = (over = {}) => ({ link: "https://medal.tv/clips/1", title: "Clip", ...over });

test("a clip is downloaded once it carries a savedAs", () => {
  assert.equal(isDownloaded(clip({ savedAs: "Clip.mp4" })), true);
  assert.equal(isDownloaded(clip()), false, "no savedAs means it was never written");
  assert.equal(isDownloaded(clip({ savedAs: "" })), false, "an empty savedAs is not a save");
  assert.equal(isDownloaded(undefined), false);
});

test("downloadable drops the saved clips while the skip is on", () => {
  const clips = [clip({ link: "a", savedAs: "a.mp4" }), clip({ link: "b" }), clip({ link: "c", savedAs: "c.mp4" })];
  assert.deepEqual(
    downloadable(clips, true).map((c) => c.link),
    ["b"],
  );
});

test("downloadable keeps everything when the skip is off", () => {
  const clips = [clip({ link: "a", savedAs: "a.mp4" }), clip({ link: "b" })];
  assert.deepEqual(
    downloadable(clips, false).map((c) => c.link),
    ["a", "b"],
    "unticking the skip lets a re-download through — the server never refuses one itself");
});

test("downloadable skips by default when no preference is passed", () => {
  const clips = [clip({ link: "a", savedAs: "a.mp4" }), clip({ link: "b" })];
  assert.deepEqual(
    downloadable(clips).map((c) => c.link),
    ["b"],
    "undefined skip is treated as on, matching the default");
});

test("the skip preference is on until it's explicitly turned off", () => {
  assert.equal(skipDownloaded(fakeStorage()), true, "a fresh page defaults to skipping");
  assert.equal(skipDownloaded(fakeStorage({ "badge.skipDownloaded": "1" })), true);
  assert.equal(skipDownloaded(fakeStorage({ "badge.skipDownloaded": "0" })), false);
});

test("setSkipDownloaded writes the value a later read picks up", () => {
  const storage = fakeStorage();
  setSkipDownloaded(false, storage);
  assert.equal(storage._dump()["badge.skipDownloaded"], "0");
  assert.equal(skipDownloaded(storage), false);

  setSkipDownloaded(true, storage);
  assert.equal(skipDownloaded(storage), true);
});

test("a storage that throws falls back to the default rather than breaking the page", () => {
  const broken = {
    getItem: () => {
      throw new Error("SecurityError: storage disabled");
    },
    setItem: () => {
      throw new Error("SecurityError: storage disabled");
    },
  };
  assert.equal(skipDownloaded(broken), true, "private mode must not turn the skip off");
  assert.doesNotThrow(() => setSkipDownloaded(false, broken), "toggling the box can't crash on a throw");
});
