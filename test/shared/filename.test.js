import { test } from "node:test";
import assert from "node:assert/strict";

import {
  ALL_PARTS,
  DATE_FORMATS,
  DEFAULT_DATE_FORMAT,
  DEFAULT_SETTINGS,
  PARTS,
  buildFilename,
  isFormat,
  isPart,
  normalizeSettings,
  titleCase,
  validateSettings,
  withDateFormat,
  withMovedPart,
  withToggledPart,
} from "../../shared/filename.js";
import { MAX_STEM_BYTES, utf8Bytes } from "../../shared/filename-limit.js";

const CLIP = {
  game: "league of legends",
  username: "exampleuser",
  title: "My  Clip!!",
  date: "2024-03-05T10:11:12Z",
};

/** Settings with a different order/enabled/format, so a test can say what it means. */
const settings = ({ order = ALL_PARTS, enabled = ALL_PARTS, dateFormat = DEFAULT_DATE_FORMAT } = {}) => ({
  order: [...order],
  enabled: [...enabled],
  dateFormat,
});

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

test("buildFilename joins the parts and sanitises them", () => {
  const name = buildFilename(CLIP, DEFAULT_SETTINGS, "UTC");
  // Spaces become hyphens, disallowed characters are dropped, parts are joined with "_".
  assert.equal(name, "League-Of-Legends_exampleuser_My-Clip_2024-03-05_10.11.12");
});

test("buildFilename falls back to the defaults when handed nothing", () => {
  // The server's defaults and the panel's are the same object, so a caller that passes nothing
  // gets the name the panel would have previewed.
  assert.equal(buildFilename(CLIP), buildFilename(CLIP, DEFAULT_SETTINGS, "UTC"));
});

test("a title in another script survives", () => {
  // Stripping everything outside a-zA-Z used to save "João" as "Joo" and a title written entirely
  // in Japanese as nothing at all.
  assert.equal(buildFilename({ title: "João", date: "2024-03-05T10:11:12Z" }, DEFAULT_SETTINGS, "UTC"), "João_2024-03-05_10.11.12");
  assert.match(buildFilename({ title: "ゲームの実況", date: "2024-03-05T10:11:12Z" }, DEFAULT_SETTINGS, "UTC"), /^ゲームの実況_/);
});

test("a long title loses bytes, the date and time don't", () => {
  // Slicing the joined name used to cut the timestamp off the end, which is the only part that
  // tells two clips with the same title apart.
  const name = buildFilename({ title: "あ".repeat(200), date: "2024-03-05T10:11:12Z" }, DEFAULT_SETTINGS, "UTC");
  assert.ok(utf8Bytes(name) <= MAX_STEM_BYTES, `${utf8Bytes(name)} bytes`);
  assert.match(name, /_2024-03-05_10\.11\.12$/);
  assert.match(name, /^あ+/);
});

test("a trimmed name is never cut mid-character", () => {
  const name = buildFilename({ title: "😀".repeat(200), date: "2024-03-05T10:11:12Z" }, DEFAULT_SETTINGS, "UTC");
  assert.ok(utf8Bytes(name) <= MAX_STEM_BYTES);
  assert.doesNotMatch(name, /[\uD800-\uDFFF]/, "a lone surrogate would reach the disk as a ?");
});

test("a clip with nothing on it still gets a filename", () => {
  // The date and time parts fall back to their placeholders rather than vanishing, so the
  // name is never empty (an empty name would save a file called just ".mp4").
  assert.equal(buildFilename({}, DEFAULT_SETTINGS, "UTC"), "0000-00-00_00.00.00");
});

// ---- part order and which parts are on ----

test("only the enabled parts appear, in the order given", () => {
  const name = buildFilename(CLIP, settings({ order: ["time", "title", "game"], enabled: ["time", "title", "game"] }), "UTC");
  assert.equal(name, "10.11.12_My-Clip_League-Of-Legends");
});

test("a part that is off is left out even when it sits in the order", () => {
  const name = buildFilename(CLIP, settings({ enabled: ["game", "title", "date"] }), "UTC");
  assert.doesNotMatch(name, /exampleuser/);
  assert.doesNotMatch(name, /\d\d\.\d\d\.\d\d/);
  assert.equal(name, "League-Of-Legends_My-Clip_2024-03-05");
});

test("an enabled part whose text is empty is skipped, not left as a bare separator", () => {
  // Game is on but this clip has no game: the name must not start with "_".
  const name = buildFilename({ title: "x", date: "2024-03-05T10:11:12Z" }, settings({ enabled: ["game", "title", "date", "time"] }), "UTC");
  assert.equal(name, "x_2024-03-05_10.11.12");
});

test("every part can be moved to the front", () => {
  const leads = {
    game: "League-Of-Legends_",
    username: "exampleuser_",
    title: "My-Clip_",
    date: "2024-03-05_",
    time: "10.11.12_",
  };
  for (const part of ALL_PARTS) {
    const order = [part, ...ALL_PARTS.filter((p) => p !== part)];
    const name = buildFilename(CLIP, settings({ order }), "UTC");
    assert.ok(name.startsWith(leads[part]), `${part} should lead, got ${name}`);
  }
});

test("a settings object naming no usable part still gets a name", () => {
  // Nothing the UI can produce, but a hand-written file could: the answer must not be "".
  assert.equal(buildFilename(CLIP, { order: ALL_PARTS, enabled: [], dateFormat: "iso" }, "UTC"), "clip");
});

// ---- date formats ----

test("each date format builds its own fragment", () => {
  const clip = { title: "x", date: "2024-03-05T10:11:12Z" };
  const expected = {
    iso: "2024-03-05",
    compact: "20240305",
    dmy: "05-03-2024",
    mdy: "03-05-2024",
    dotted: "05.03.2024",
  };
  for (const [key, fragment] of Object.entries(expected)) {
    assert.ok(DATE_FORMATS[key], `${key} is advertised`);
    const name = buildFilename(clip, settings({ enabled: ["title", "date"], dateFormat: key }), "UTC");
    assert.equal(name, `x_${fragment}`, key);
  }
});

test("an unparseable date produces the format's placeholder, not NaN", () => {
  const name = buildFilename({ title: "x", date: "not a date" }, DEFAULT_SETTINGS, "UTC");
  assert.doesNotMatch(name, /NaN/);
  assert.match(name, /0000-00-00_00\.00\.00/);
});

test("an unparseable date uses the chosen format's placeholder", () => {
  assert.match(buildFilename({ title: "x", date: null }, settings({ dateFormat: "dmy" }), "UTC"), /^x_00-00-0000_00\.00\.00$/);
});

// ---- timezone ----

test("a July clip and a December clip get the right local time in America/Los_Angeles", () => {
  // The whole reason a zone name travels instead of a minute offset: the offset is −8 in January
  // and −7 in July, so one number is wrong for half the year. Both instants below are 20:00 UTC.
  const july = { title: "j", date: "2026-07-04T20:00:00Z" };
  const december = { title: "d", date: "2026-12-25T20:00:00Z" };
  const zone = "America/Los_Angeles";

  assert.equal(buildFilename(july, settings({ enabled: ["title", "date", "time"] }), zone), "j_2026-07-04_13.00.00");
  assert.equal(buildFilename(december, settings({ enabled: ["title", "date", "time"] }), zone), "d_2026-12-25_12.00.00");
});

test("the date part follows the zone too, not just the time", () => {
  // 11:00 UTC is the previous day behind UTC−8, so a name built in the wrong zone carries the
  // wrong *date*, which is worse than the wrong hour: it sorts into the wrong month.
  const clip = { title: "x", date: "2026-01-15T02:30:00Z" };
  assert.equal(buildFilename(clip, settings({ enabled: ["title", "date", "time"] }), "America/Los_Angeles"), "x_2026-01-14_18.30.00");
  assert.equal(buildFilename(clip, settings({ enabled: ["title", "date", "time"] }), "UTC"), "x_2026-01-15_02.30.00");
});

test("an invalid timezone falls back to UTC rather than throwing", () => {
  const clip = { title: "x", date: "2026-07-04T20:00:00Z" };
  for (const bad of ["Not/AZone", "", "   ", null, undefined, 480, { offset: 480 }, "UTC+8"]) {
    assert.equal(
      buildFilename(clip, settings({ enabled: ["title", "date", "time"] }), /** @type {any} */ (bad)),
      buildFilename(clip, settings({ enabled: ["title", "date", "time"] }), "UTC"),
      `${String(bad)} should name in UTC`,
    );
  }
});

test("a zone with no DST still names correctly", () => {
  // UTC±0 and a fixed-offset zone are the cases where an offset *would* have worked, so they're
  // worth pinning: the fallback must not break the simple case.
  assert.equal(
    buildFilename({ title: "x", date: "2026-07-04T20:00:00Z" }, settings({ enabled: ["title", "date", "time"] }), "Asia/Kolkata"),
    "x_2026-07-05_01.30.00",
  );
});

test("midnight is 00.00.00, not 12.00.00", () => {
  // `hour: "2-digit"` without `hourCycle` gives "12" for midnight in en-US, which would collide
  // with noon and read as a clip recorded at midday.
  const name = buildFilename({ title: "x", date: "2026-01-01T00:00:00Z" }, settings({ enabled: ["title", "time"] }), "UTC");
  assert.equal(name, "x_00.00.00");
});

// ---- validation ----

test("the defaults validate", () => {
  assert.deepEqual(normalizeSettings(DEFAULT_SETTINGS), {
    order: [...ALL_PARTS],
    enabled: [...ALL_PARTS],
    dateFormat: DEFAULT_DATE_FORMAT,
  });
});

test("normalizeSettings accepts a reordered, partly-disabled settings object", () => {
  const raw = { order: ["time", "date", "title", "username", "game"], enabled: ["time", "title"], dateFormat: "dmy" };
  assert.deepEqual(normalizeSettings(raw), raw);
});

test("normalizeSettings rejects everything the store must refuse", () => {
  const bad = [
    undefined,
    null,
    "iso",
    [],
    42,
    {},
    // order: not every part, a repeated part, an unknown part, not a list
    { order: ["game", "username", "title", "date"], enabled: ["game"], dateFormat: "iso" },
    { order: ["game", "game", "title", "date", "time"], enabled: ["game"], dateFormat: "iso" },
    { order: ["game", "username", "title", "date", "constructor"], enabled: ["game"], dateFormat: "iso" },
    { order: "game", enabled: ["game"], dateFormat: "iso" },
    // enabled: empty, unknown part, repeated, not a list
    { order: ALL_PARTS, enabled: [], dateFormat: "iso" },
    { order: ALL_PARTS, enabled: ["game", "toString"], dateFormat: "iso" },
    { order: ALL_PARTS, enabled: ["game", "game"], dateFormat: "iso" },
    { order: ALL_PARTS, enabled: "game", dateFormat: "iso" },
    // dateFormat: unknown, wrong type, missing
    { order: ALL_PARTS, enabled: ["game"], dateFormat: "beep" },
    { order: ALL_PARTS, enabled: ["game"], dateFormat: 1 },
    { order: ALL_PARTS, enabled: ["game"] },
  ];
  for (const raw of bad) {
    assert.equal(normalizeSettings(raw), null, `${JSON.stringify(raw)} should be rejected`);
    assert.equal(validateSettings(raw).ok, false, `${JSON.stringify(raw)} should be refused with a reason`);
  }
});

test("a refusal says what's wrong, in terms of the field", () => {
  assert.match(validateSettings({ order: ["game"], enabled: ["game"], dateFormat: "iso" }).message, /order/);
  assert.match(validateSettings({ order: ALL_PARTS, enabled: [], dateFormat: "iso" }).message, /at least one part/);
  assert.match(validateSettings({ order: ALL_PARTS, enabled: ["game"], dateFormat: "nope" }).message, /dateFormat/);
  assert.match(validateSettings("nope").message, /JSON body/);
});

test("validateSettings hands back the same thing normalizeSettings would", () => {
  const raw = { order: [...ALL_PARTS].reverse(), enabled: ["date"], dateFormat: "compact" };
  assert.deepEqual(validateSettings(raw).settings, normalizeSettings(raw));
});

test("isPart and isFormat refuse prototype keys", () => {
  // "constructor" is truthy and present via the prototype chain, so an `in` check would let it
  // through and then throw when its `.build` is read.
  assert.equal(isPart("constructor"), false);
  assert.equal(isPart("toString"), false);
  assert.equal(isPart("__proto__"), false);
  assert.equal(isPart(null), false);
  assert.equal(isPart("game"), true);
  assert.equal(isFormat("constructor"), false);
  assert.equal(isFormat("iso"), true);
});

// ---- the settings helpers the panel builds on ----

test("withMovedPart reorders without touching the rest", () => {
  const moved = withMovedPart(DEFAULT_SETTINGS, "time", "game", true);
  assert.deepEqual(moved.order, ["time", "game", "username", "title", "date"]);
  assert.deepEqual(moved.enabled, DEFAULT_SETTINGS.enabled, "toggling is a different question from ordering");
  assert.deepEqual(DEFAULT_SETTINGS.order, ALL_PARTS, "the settings handed in are not mutated");

  const after = withMovedPart(DEFAULT_SETTINGS, "time", "title", false);
  assert.deepEqual(after.order, ["game", "username", "title", "time", "date"]);

  // Moving a part onto itself, or with a bogus name, changes nothing.
  assert.equal(withMovedPart(DEFAULT_SETTINGS, "game", "game", true), DEFAULT_SETTINGS);
  assert.equal(withMovedPart(DEFAULT_SETTINGS, "bogus", "game", true), DEFAULT_SETTINGS);
});

test("withToggledPart switches a part, and refuses to switch off the last one", () => {
  const off = withToggledPart(DEFAULT_SETTINGS, "time");
  assert.deepEqual(off.enabled, ALL_PARTS.filter((part) => part !== "time"));
  assert.equal(withToggledPart(off, "time").enabled.includes("time"), true, "switching it back on works");

  const one = withToggledPart(DEFAULT_SETTINGS, "game");
  const last = withToggledPart({ ...one, enabled: ["game"] }, "game");
  assert.equal(last, null, "a name with no parts is a file called \".mp4\"");

  assert.equal(withToggledPart(DEFAULT_SETTINGS, "constructor"), null);
  assert.equal(withToggledPart(DEFAULT_SETTINGS, null), null);
});

test("withDateFormat accepts only known formats", () => {
  assert.equal(withDateFormat(DEFAULT_SETTINGS, "dmy").dateFormat, "dmy");
  assert.equal(withDateFormat(DEFAULT_SETTINGS, "constructor"), null);
  assert.equal(DEFAULT_SETTINGS.dateFormat, DEFAULT_DATE_FORMAT, "the settings handed in are not mutated");
});

test("the defaults are frozen", () => {
  // The store, the route and the panel all read the same object; a caller that wrote to it would
  // change what every other caller thinks the defaults are.
  assert.ok(Object.isFrozen(DEFAULT_SETTINGS));
  assert.ok(Object.isFrozen(DEFAULT_SETTINGS.order));
});
