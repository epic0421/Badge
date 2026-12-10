import { test } from "node:test";
import assert from "node:assert/strict";

import { matchesFilter, parseFilter } from "../../public/js/lib/filter.js";

test("an empty filter has no words and matches everything", () => {
  assert.deepEqual(parseFilter(""), []);
  assert.deepEqual(parseFilter("   "), []);
  assert.deepEqual(parseFilter(undefined), []);

  assert.equal(matchesFilter({ title: "anything" }, parseFilter("")), true);
  assert.equal(matchesFilter({ title: "" }, parseFilter("  ")), true);
});

test("extra whitespace doesn't create extra words", () => {
  assert.deepEqual(parseFilter("  rocket   league  "), ["rocket", "league"]);
  assert.deepEqual(parseFilter("rocket\tleague\nace"), ["rocket", "league", "ace"]);
});

test("matching is case-insensitive", () => {
  const terms = parseFilter("ROCKET");
  assert.equal(matchesFilter({ title: "Rocket League ace" }, terms), true);
});

test("every word must appear, in any order", () => {
  const clip = { title: "Carson on some shit fr fr" };
  assert.equal(matchesFilter(clip, parseFilter("carson shit")), true);
  assert.equal(matchesFilter(clip, parseFilter("shit carson")), true);
  assert.equal(matchesFilter(clip, parseFilter("carson never")), false);
});

test("words match anywhere in the title, including inside a longer word", () => {
  const terms = parseFilter("val");
  assert.equal(matchesFilter({ title: "my valorant ace" }, terms), true);
  assert.equal(matchesFilter({ title: "rocket league" }, terms), false);
});

test("a clip with no title matches nothing but an empty filter", () => {
  assert.equal(matchesFilter({}, parseFilter("lag")), false);
  assert.equal(matchesFilter({ title: null }, parseFilter("lag")), false);
  assert.equal(matchesFilter({}, parseFilter("")), true);
});
