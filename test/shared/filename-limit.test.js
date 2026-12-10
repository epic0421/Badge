import { test } from "node:test";
import assert from "node:assert/strict";

import { MAX_NAME_BYTES, MAX_STEM_BYTES, truncateToBytes, utf8Bytes } from "../../shared/filename-limit.js";

test("the browser's budget leaves room for what the server appends", () => {
  // ".mp4" plus a "_N" dedup suffix are added after the browser trimmed, so the stem has to stop
  // short of the filesystem's limit rather than reach it.
  assert.ok(MAX_STEM_BYTES < MAX_NAME_BYTES);
  assert.ok(MAX_NAME_BYTES - MAX_STEM_BYTES >= ".mp4".length + "_9999".length);
});

test("utf8Bytes counts bytes, not characters", () => {
  assert.equal(utf8Bytes("abc"), 3);
  assert.equal(utf8Bytes("あ"), 3);
  assert.equal(utf8Bytes("😀"), 4);
});

test("truncateToBytes leaves short text alone", () => {
  assert.equal(truncateToBytes("short", 255), "short");
  assert.equal(truncateToBytes("", 255), "");
  assert.equal(truncateToBytes("anything", 0), "");
});

test("a cut never lands inside a character", () => {
  // 360 bytes of Japanese: the 255th byte falls in the middle of a character, and slicing there
  // would leave a lone surrogate that survives into the filename as a replacement character.
  const name = truncateToBytes("あ".repeat(120), 255);
  assert.ok(utf8Bytes(name) <= 255);
  assert.equal(name, "あ".repeat(85));
  assert.doesNotMatch(name, /[\uD800-\uDFFF]/);
});

test("a cut never splits a surrogate pair", () => {
  const name = truncateToBytes("a😀b😀c", 3);
  assert.equal(name, "a");
  assert.doesNotMatch(name, /[\uD800-\uDFFF]/);
});

test("the result round-trips to the same bytes it was cut to", () => {
  const text = "Joãoのゲーム😀".repeat(40);
  const name = truncateToBytes(text, 100);
  assert.equal(utf8Bytes(name), Buffer.byteLength(name, "utf8"));
  assert.ok(text.startsWith(name));
});
