import { test } from "node:test";
import assert from "node:assert/strict";

import { formatDate } from "../../public/js/lib/format.js";

test("a missing or unparseable date renders as an empty string", () => {
  assert.equal(formatDate(""), "");
  assert.equal(formatDate(undefined), "");
  assert.equal(formatDate(null), "");
  assert.equal(formatDate("not a date"), "");
});

test("a zero timestamp is a valid date", () => {
  const expected = new Intl.DateTimeFormat(undefined, { year: "numeric", month: "numeric", day: "numeric" }).format(new Date(0));
  assert.equal(formatDate(0), expected);
});

test("a valid date renders in the viewer's own locale, not a fixed format", () => {
  const iso = "2024-03-05T10:11:12Z";
  // The helper promises Intl's short date for the runtime locale, so compare against that
  // directly rather than hard-coding one country's shape.
  const expected = new Intl.DateTimeFormat(undefined, { year: "numeric", month: "numeric", day: "numeric" }).format(new Date(iso));
  assert.equal(formatDate(iso), expected);
  // Whatever the locale, it must contain the year and not be empty.
  assert.ok(formatDate(iso).includes("2024"));
});

test("the date is shown in local calendar parts, not forced to UTC", () => {
  // An instant at midday has the same calendar day locally and in UTC, so it can't tell the two
  // apart — which is exactly the trap a weaker version of this test fell into. Pick one near a
  // day boundary instead: local 00:30 rolls back a day when read as UTC east of Greenwich, local
  // 23:30 rolls forward when read as UTC west of it.
  const boundary = [0, 23]
    .map((hours) => new Date(2024, 0, 9, hours, 30))
    .find((d) => d.getDate() !== d.getUTCDate());

  // In a UTC runtime local and UTC are the same zone and nothing can distinguish them.
  if (!boundary) return;

  const iso = boundary.toISOString();
  const forcedToUtc = new Intl.DateTimeFormat(undefined, {
    year: "numeric",
    month: "numeric",
    day: "numeric",
    timeZone: "UTC",
  });

  // The answer must not be the one you'd get by reading the instant as UTC.
  assert.notEqual(formatDate(iso), forcedToUtc.format(boundary));
});
