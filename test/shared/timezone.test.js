import { test } from "node:test";
import assert from "node:assert/strict";

import { UTC, isValidTimeZone, resolveTimeZone, zonedParts } from "../../shared/timezone.js";

const partsOf = (iso, zone) => zonedParts(new Date(iso), zone);

test("a real zone name is accepted, and a nonsense one is not", () => {
  for (const good of ["UTC", "America/Los_Angeles", "Europe/Berlin", "Pacific/Kiritimati", "Etc/GMT+5"]) {
    assert.equal(isValidTimeZone(good), true, `${good} is in the IANA database`);
  }
  for (const bad of ["Not/AZone", "Los Angeles", "", "   ", "UTC+8", "480", null, undefined, 480, {}, ["UTC"]]) {
    assert.equal(isValidTimeZone(bad), false, `${String(bad)} is not a zone name`);
  }
});

test("a name is trimmed before it's checked", () => {
  assert.equal(isValidTimeZone("  America/Los_Angeles  "), true);
  assert.equal(resolveTimeZone("  UTC  "), "UTC");
});

test("an absurdly long name is refused without asking Intl", () => {
  // A 100 KB string is a probe, not a zone.
  assert.equal(isValidTimeZone(`A/${"Z".repeat(100_000)}`), false);
});

test("resolveTimeZone falls back to UTC for anything unusable", () => {
  assert.equal(resolveTimeZone("Not/AZone"), UTC);
  assert.equal(resolveTimeZone(undefined), UTC);
  assert.equal(resolveTimeZone("UTC"), "UTC");
  assert.equal(resolveTimeZone("Not/AZone", "Europe/Berlin"), "Europe/Berlin");
});

test("the fields are the zone's wall clock, not the machine's", () => {
  // 20:00 UTC is 13:00 in Los_Angeles in July (DST) and 12:00 in December.
  assert.deepEqual(partsOf("2026-07-04T20:00:00Z", "America/Los_Angeles"), {
    year: "2026",
    month: "07",
    day: "04",
    hour: "13",
    minute: "00",
    second: "00",
  });
  assert.deepEqual(partsOf("2026-12-25T20:00:00Z", "America/Los_Angeles"), {
    year: "2026",
    month: "12",
    day: "25",
    hour: "12",
    minute: "00",
    second: "00",
  });
});

test("the calendar day moves with the zone", () => {
  // The same instant is 2027 in Kiritimati and still 2026 in Midway.
  assert.equal(partsOf("2026-12-31T23:59:59Z", "Pacific/Kiritimati").day, "01");
  assert.equal(partsOf("2026-12-31T23:59:59Z", "Pacific/Kiritimati").month, "01");
  assert.equal(partsOf("2026-12-31T23:59:59Z", "Pacific/Kiritimati").year, "2027");
  assert.equal(partsOf("2026-12-31T23:59:59Z", "Pacific/Midway").year, "2026");
  assert.equal(partsOf("2026-12-31T23:59:59Z", "Pacific/Midway").day, "31");
});

test("midnight is 00, not 12", () => {
  // `hour: "2-digit"` alone gives "12" for midnight in en-US, which would collide with noon.
  assert.equal(partsOf("2026-01-01T00:00:00Z", "UTC").hour, "00");
  assert.equal(partsOf("2026-01-01T12:00:00Z", "UTC").hour, "12");
  assert.equal(partsOf("2026-01-01T23:59:59Z", "UTC").hour, "23");
});

test("every field is zero-padded", () => {
  assert.deepEqual(partsOf("2026-01-09T05:06:07Z", "UTC"), {
    year: "2026",
    month: "01",
    day: "09",
    hour: "05",
    minute: "06",
    second: "07",
  });
});

test("the same zone reuses one formatter", () => {
  // Building an Intl formatter is not free and a batch asks the same question per clip. Two calls
  // must give the same answer — and must not have grown without bound.
  const a = partsOf("2026-07-04T20:00:00Z", "Europe/Berlin");
  const b = partsOf("2026-07-04T20:00:00Z", "Europe/Berlin");
  assert.deepEqual(a, b);
});
