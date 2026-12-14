import { test } from "node:test";
import assert from "node:assert/strict";

import { DEFAULT_SETTINGS } from "../../shared/filename.js";
import {
  MIN_LINK_ROWS,
  SAMPLE_CLIP,
  downloadLabel,
  formatBytes,
  linkRows,
  summaryLine,
  templateExample,
} from "../../shared/boot-state.js";

// These five functions are the answers the page paints before any JavaScript has run, so the server
// writes them into the HTML and the renderer later writes the same strings into the live DOM. When the
// two disagree, the disagreement is a visible jump on every refresh — which makes "both sides say the
// same thing" worth pinning here, in the one copy both sides use.
//
// The cards passed to `summaryLine` and `downloadLabel` are the *server's* shape, which names the size
// fields `size` and `probed`; the browser renames them when it adopts the list.

test("the links box is as tall as the draft it holds, and never shorter than five rows", () => {
  assert.equal(linkRows(""), MIN_LINK_ROWS);
  assert.equal(linkRows("one link"), MIN_LINK_ROWS);
  assert.equal(linkRows("a\nb\nc\nd"), MIN_LINK_ROWS, "four lines still fits the shipped five rows");
  assert.equal(linkRows("a\nb\nc\nd\ne"), 5);
  assert.equal(linkRows("a\nb\nc\nd\ne\nf"), 6);
  assert.equal(linkRows("a\nb\nc\nd\ne\nf\ng\n"), 8, "a trailing newline is an empty eighth line, which is what the box shows");
  assert.equal(linkRows(null), MIN_LINK_ROWS);
  assert.equal(linkRows(undefined), MIN_LINK_ROWS);
});

test("the row count is the box's only dimension", () => {
  // The box never scrolls vertically and never wraps, so `rows` fully determines its height and the
  // server can size it by counting newlines. If the CSS ever starts wrapping or scrolling, this
  // assumption — and the injected `rows` — stop being the height, and the shift comes back.
  assert.ok(MIN_LINK_ROWS > 1, "an empty box still reserves a few lines");
});

test("the template example is the sample clip's name, or nothing when the template is nothing", () => {
  // The sample clip's date carries an explicit zone, so the instant is the same on every machine and
  // only the zone it is *named in* varies. Pinned in UTC, the answer is fixed; the machine running the
  // suite can't move it. Before the date was zone-qualified it was read as local time, and this
  // assertion passed in Los Angeles and failed in CI's UTC container.
  assert.equal(
    templateExample(DEFAULT_SETTINGS, "UTC"),
    "Minecraft_username_Best-clip-title-ever_2026-01-17_14.05.33",
  );

  // A template with every part unticked produces "clip", which is not a name worth a line of its own.
  const empty = { order: DEFAULT_SETTINGS.order, enabled: [], dateFormat: DEFAULT_SETTINGS.dateFormat };
  assert.equal(templateExample(empty, "UTC"), "");
  assert.equal(templateExample(null, "UTC"), "", "settings the server hasn't answered for yet");

  // The zone is the caller's, and it shows: the same clip named in two zones two days apart.
  const dateOnly = { order: ["date"], enabled: ["date"], dateFormat: "iso" };
  assert.equal(templateExample(dateOnly, "UTC"), "2026-01-17");
  assert.equal(templateExample(dateOnly, "Pacific/Kiritimati"), "2026-01-18");
});

test("the summary line counts clips, and only adds a size once every clip is counted", () => {
  const card = (over = {}) => ({ link: "https://medal.tv/clips/1/x", size: 0, probed: false, ...over });

  assert.equal(summaryLine([]), "");
  assert.equal(summaryLine([], 3), "Nothing queued", "an empty queue over a non-empty record says so");
  assert.equal(summaryLine([card()]), "1 clip");
  assert.equal(summaryLine([card(), card()]), "2 clips");
  assert.equal(summaryLine([card(), card()], 4), "2 clips");

  // One unprobed card is enough to hold the size back: a total that's about to grow isn't a total.
  const sized = [card({ size: 5_000_000, probed: true }), card({ size: 8_000_000, probed: true })];
  assert.equal(summaryLine(sized), "2 clips · about 12 MB");
  assert.equal(summaryLine([...sized, card()]), "3 clips", "the third card is still being counted");

  // `probed` isn't the only way a size becomes final — a card that has a size has one.
  assert.equal(summaryLine([card({ size: 123 })]), "1 clip · about 123 B");

  // Failures are spelled out because a clip count can't show them, and they may be on another page.
  assert.equal(summaryLine([card({ failed: true }), card()]), "2 clips · 1 failed");
  // A failed clip that hasn't been counted holds the size back too — the renderer's rule is about
  // whether every clip's size is final, not about whether it succeeded.
  assert.equal(
    summaryLine([...sized, card({ failed: true, probed: true })]),
    "3 clips · about 12 MB · 1 failed",
    "all three clauses, in the order the renderer puts them",
  );
});

test("the Download label describes the selection, not the queue", () => {
  const card = (over = {}) => ({ link: "https://medal.tv/clips/1/x", size: 0, probed: false, ...over });

  assert.equal(downloadLabel([]), "Download");
  assert.equal(downloadLabel([card({ selected: false })]), "Download", "nothing chosen");
  assert.equal(downloadLabel([card()]), "Download 1 clip");
  assert.equal(downloadLabel([card(), card()]), "Download 2 clips");

  // Deselected clips are excluded from both the count and the bytes.
  assert.equal(
    downloadLabel([card({ size: 4_000_000, probed: true }), card({ size: 9_000_000, probed: true, selected: false })]),
    "Download 1 clip · 3.8 MB",
  );

  // The size clause waits for the selection to be fully counted, same rule as the summary.
  assert.equal(downloadLabel([card({ size: 4_000_000, probed: true }), card()]), "Download 2 clips");
  assert.equal(
    downloadLabel([card({ size: 4_000_000, probed: true }), card({ size: 9_000_000, probed: true })]),
    "Download 2 clips · 12 MB",
  );
});

test("the summary and the label agree about the bytes they both show", () => {
  // They quote the same queue and the same sizes, so a total that reads one way in the line above the
  // queue and another way on the button is a bug in this file rather than in the page.
  const sized = [
    { link: "https://medal.tv/clips/1/x", size: 4_000_000, probed: true },
    { link: "https://medal.tv/clips/2/x", size: 9_000_000, probed: true },
  ];
  assert.match(summaryLine(sized), /about 12 MB/);
  assert.match(downloadLabel(sized), /· 12 MB$/);
});

test("formatBytes rounds the way the page has always rounded", () => {
  assert.equal(formatBytes(0), "0 B");
  assert.equal(formatBytes(0.4), "0 B", "a smoothed rate under one byte must not index units[-1]");
  assert.equal(formatBytes(-1), "0 B");
  assert.equal(formatBytes(Number.NaN), "0 B");
  assert.equal(formatBytes(999), "999 B");
  assert.equal(formatBytes(1024), "1.0 KB");
  assert.equal(formatBytes(1536), "1.5 KB");
  assert.equal(formatBytes(20_480), "20 KB", "ten and above drop the decimal");
  assert.equal(formatBytes(15 * 1024 * 1024), "15 MB");
  assert.equal(formatBytes(3.5 * 1024 ** 3), "3.5 GB");
  assert.equal(formatBytes(512 * 1024 ** 3), "512 GB", "it stops at GB rather than inventing TB");
});

test("the sample clip is a fixed instant", () => {
  // A preview that moved with the clock would look like a name the server might produce without being
  // one it would, and the injected sentence would disagree with the drawer on a reload.
  assert.deepEqual(SAMPLE_CLIP, {
    game: "Minecraft",
    username: "username",
    title: "Best clip title ever",
    date: "2026-01-17T14:05:33Z",
  });

  // "Fixed" only holds if the string says so. Without the trailing zone, `new Date` reads it as the
  // machine's local time and the instant moves with wherever the server happens to run — which is how
  // the painted filename came to differ between a laptop and CI.
  assert.match(SAMPLE_CLIP.date, /(?:Z|[+-]\d{2}:\d{2})$/, "the date must state its zone");
});
