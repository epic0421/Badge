import { test } from "node:test";
import assert from "node:assert/strict";

import {
  DEFAULT_ORDER,
  DATE_FORMATS,
  getOrder,
  isEnabled,
  enabledCount,
  getDateFormat,
  makeFilename,
  movePart,
  isBeforeMidpoint,
  resetParts,
  setDateFormat,
  titleCase,
  togglePart,
} from "../../public/js/lib/filename.js";
import { MAX_STEM_BYTES, utf8Bytes } from "../../shared/filename-limit.js";

const CLIP = {
  game: "league of legends",
  username: "exampleuser",
  title: "My  Clip!!",
  date: "2024-03-05T10:11:12",
};

test("titleCase capitalises words", () => {
  assert.equal(titleCase("league of legends"), "League Of Legends");
  assert.equal(titleCase(""), "");
});

test("titleCase leaves accented letters alone", () => {
  // `\b\w` treats every non-ASCII letter as a word boundary, so these used to come out as
  // "PokéMon", "JoãO" and "üBer".
  assert.equal(titleCase("pokémon"), "Pokémon");
  assert.equal(titleCase("joão"), "João");
  assert.equal(titleCase("über league"), "Über League");
  assert.equal(titleCase("JOÃO"), "JOÃO");
});

test("titleCase leaves the tail of a contraction alone", () => {
  // An apostrophe is not a letter, so "capitalise after any non-letter" produced "Assassin'S
  // Creed" and "Don'T" — and game names are full of contractions.
  assert.equal(titleCase("assassin's creed"), "Assassin's Creed");
  assert.equal(titleCase("assassin’s creed"), "Assassin’s Creed"); // curly
  assert.equal(titleCase("don't"), "Don't");
  assert.equal(titleCase("garry's mod"), "Garry's Mod");
  assert.equal(titleCase("don't starve together"), "Don't Starve Together");
});

test("makeFilename joins the parts and sanitises them", () => {
  const name = makeFilename(CLIP);
  // Spaces become hyphens, disallowed characters are dropped, parts are joined with "_".
  assert.equal(name, "League-Of-Legends_exampleuser_My-Clip_2024-03-05_10.11.12");
});

test("a title in another script survives", () => {
  // Stripping everything outside a-zA-Z used to save "João" as "Joo" and a title written entirely
  // in Japanese as nothing at all.
  assert.equal(makeFilename({ title: "João", date: "2024-03-05T10:11:12" }), "João_2024-03-05_10.11.12");
  assert.match(makeFilename({ title: "ゲームの実況", date: "2024-03-05T10:11:12" }), /^ゲームの実況_/);
});

test("a long title loses bytes, the date and time don't", () => {
  // Slicing the joined name used to cut the timestamp off the end, which is the only part that
  // tells two clips with the same title apart.
  resetParts();
  const name = makeFilename({ title: "あ".repeat(200), date: "2024-03-05T10:11:12" });
  assert.ok(utf8Bytes(name) <= MAX_STEM_BYTES, `${utf8Bytes(name)} bytes`);
  assert.match(name, /_2024-03-05_10\.11\.12$/);
  assert.match(name, /^あ+/);
});

test("a trimmed name is never cut mid-character", () => {
  const name = makeFilename({ title: "😀".repeat(200), date: "2024-03-05T10:11:12" });
  assert.ok(utf8Bytes(name) <= MAX_STEM_BYTES);
  assert.doesNotMatch(name, /[\uD800-\uDFFF]/, "a lone surrogate would reach the disk as a ?");
});

test("a clip with nothing on it still gets a filename", () => {
  // The date and time parts fall back to their placeholders rather than vanishing, so the
  // name is never empty (an empty name would save a file called just ".mp4").
  assert.equal(makeFilename({}), "0000-00-00_00.00.00");
});

test("makeFilename keeps only the enabled parts", () => {
  resetParts();
  togglePart("time");
  togglePart("date");
  const name = makeFilename(CLIP);
  assert.doesNotMatch(name, /2024/);
  assert.doesNotMatch(name, /\d\d\.\d\d\.\d\d/);
  resetParts();
});

test("the last enabled part can't be switched off", () => {
  resetParts();
  for (const part of DEFAULT_ORDER) if (enabledCount() > 1) togglePart(part);
  assert.equal(enabledCount(), 1);

  const last = getOrder().find(isEnabled);
  assert.equal(togglePart(last), false, "refused to disable the only remaining part");
  assert.equal(enabledCount(), 1);

  // The refusal left it enabled, so switching a *different* part back on is what lifts the
  // count again.
  assert.equal(togglePart("game"), true);
  assert.equal(enabledCount(), 2);
  resetParts();
});

test("an unknown part name is ignored", () => {
  resetParts();
  // "constructor" is truthy and present via the prototype chain, so an `in` check would let it
  // through and then throw when its `.build` is read.
  assert.equal(togglePart("constructor"), false);
  assert.equal(togglePart("toString"), false);
  assert.equal(togglePart("__proto__"), false);
  assert.equal(togglePart(null), false);
  assert.equal(enabledCount(), DEFAULT_ORDER.length);
});

test("movePart reorders the tiles", () => {
  resetParts();
  movePart("time", "game", true);
  assert.deepEqual(getOrder(), ["time", "game", "username", "title", "date"]);

  movePart("time", "title", false);
  assert.deepEqual(getOrder(), ["game", "username", "title", "time", "date"]);

  // Moving a part onto itself, or with a bogus name, changes nothing.
  movePart("game", "game", true);
  movePart("bogus", "game", true);
  assert.deepEqual(getOrder(), ["game", "username", "title", "time", "date"]);
  resetParts();
});

test("setDateFormat accepts only known formats", () => {
  resetParts();
  setDateFormat("dmy");
  assert.equal(getDateFormat(), "dmy");
  assert.match(makeFilename(CLIP), /05-03-2024/);

  setDateFormat("constructor");
  assert.equal(getDateFormat(), "dmy", "an unknown format is ignored");
  resetParts();
  assert.equal(getDateFormat(), "iso");
});

test("every advertised date format builds a fragment", () => {
  const date = new Date(2024, 2, 5);
  for (const [name, format] of Object.entries(DATE_FORMATS)) {
    assert.equal(typeof format.build, "function", name);
    assert.match(format.build(date), /\d/, name);
    assert.match(format.label, /\d|Y|M|D/, name);
  }
});

test("an unparseable date produces the format's placeholder, not NaN", () => {
  resetParts();
  const name = makeFilename({ title: "x", date: "not a date" });
  assert.doesNotMatch(name, /NaN/);
  assert.match(name, /0000-00-00/);
});

// ---- drag side ----

/** A 100px tile whose label starts 40px in, as the panel's markup lays it out. */
const tileAt = (left = 0) => ({
  offsetWidth: 100,
  getBoundingClientRect: () => ({ left }),
});

test("a drop on the right half of a tile means after, whatever the cursor is over", () => {
  // `offsetX` is measured from the deepest element under the cursor — the label span here, not
  // the tile — so a cursor 60px into a 100px tile reported 20px and reordered to the wrong side.
  const overLabel = { clientX: 60, offsetX: 20 };
  assert.equal(isBeforeMidpoint(overLabel, tileAt()), false);

  const overGrip = { clientX: 30, offsetX: 30 };
  assert.equal(isBeforeMidpoint(overGrip, tileAt()), true);
});

test("the drop side follows the tile's position on the page, not the event's own offsets", () => {
  // The same tile shifted 500px right: a cursor at its left edge is still "before".
  assert.equal(isBeforeMidpoint({ clientX: 510, offsetX: 510 }, tileAt(500)), true);
  assert.equal(isBeforeMidpoint({ clientX: 560, offsetX: 60 }, tileAt(500)), false);
});
