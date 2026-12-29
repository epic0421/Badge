import { test } from "node:test";
import assert from "node:assert/strict";

import { DEFAULT_SETTINGS } from "../../shared/filename.js";
import {
  MIN_LINK_ROWS,
  MAX_LINK_ROWS,
  sampleClip,
  downloadLabel,
  formatBytes,
  finishedSummary,
  linkRows,
  summaryLine,
  templateExample,
} from "../../shared/boot-state.js";
import { buildFilename } from "../../shared/filename.js";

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

test("a maximum-size newline draft cannot create an unbounded textarea", () => {
  assert.equal(linkRows("\n".repeat(1_000_000)), MAX_LINK_ROWS);
});

test("the row count is the box's only dimension", () => {
  // Ordinary drafts never scroll vertically and never wrap, so `rows` fully determines their height.
  // Very large drafts are capped and scroll instead of creating an unbounded textarea.
  assert.ok(MIN_LINK_ROWS > 1, "an empty box still reserves a few lines");
});

test("the template example is the sample clip's name, or nothing when the template is nothing", () => {
  // The sample clip's date is the moment it's asked for, so the preview names a clip saved now. To
  // assert an exact string, pin the instant by handing `sampleClip` a fixed date and building the name
  // with the same call `templateExample` makes internally.
  const at = new Date("2026-01-17T14:05:33Z");
  assert.equal(
    buildFilename(sampleClip(at), DEFAULT_SETTINGS, "UTC"),
    "Minecraft_username_Best-clip-title-ever_2026-01-17_14.05.33",
  );

  // `templateExample` itself uses the live clock, so it can't be pinned to a string — but it must
  // still produce the sample clip's fixed parts and a real timestamp, and it must agree with the
  // server's own builder for the same instant.
  const live = templateExample(DEFAULT_SETTINGS, "UTC");
  assert.match(live, /^Minecraft_username_Best-clip-title-ever_\d{4}-\d{2}-\d{2}_\d{2}\.\d{2}\.\d{2}$/);

  // …and handed an instant, it names that instant exactly. This is the freeze: the server stamps one
  // instant into the page and both the sentence and the browser's rewrite build from it, so the
  // seconds never tick.
  assert.equal(templateExample(DEFAULT_SETTINGS, "UTC", at), "Minecraft_username_Best-clip-title-ever_2026-01-17_14.05.33");

  // A template with every part unticked produces "clip", which is not a name worth a line of its own.
  const empty = { order: DEFAULT_SETTINGS.order, enabled: [], dateFormat: DEFAULT_SETTINGS.dateFormat };
  assert.equal(templateExample(empty, "UTC"), "");
  assert.equal(templateExample(null, "UTC"), "", "settings the server hasn't answered for yet");

  // The zone is the caller's, and it shows: the same instant named in two zones two days apart.
  const dateOnly = { order: ["date"], enabled: ["date"], dateFormat: "iso" };
  assert.equal(buildFilename(sampleClip(at), dateOnly, "UTC"), "2026-01-17");
  assert.equal(buildFilename(sampleClip(at), dateOnly, "Pacific/Kiritimati"), "2026-01-18");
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

test("the finished card uses the same summary for server cards and browser clips", () => {
  assert.equal(
    finishedSummary([{ size: 1024 }, { sizeBytes: 1536 }], 2),
    "2 clips saved · 2 failed · 2.5 KB in total",
  );
  assert.equal(finishedSummary([], 0), "0 clips saved");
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

test("invalid or overflowing sizes do not produce a misleading total", () => {
  const huge = { link: "https://medal.tv/clips/1/x", size: 1e308, probed: true };
  const cards = Array(5000).fill(huge);
  assert.equal(summaryLine(cards), "5,000 clips");
  assert.equal(downloadLabel(cards), "Download 5000 clips");
  assert.equal(finishedSummary(cards), "5,000 clips saved");
});

test("the sample clip names a clip saved now, and states its zone", () => {
  // The preview is the name a clip saved at this moment would get, so its date is the clock, not a
  // constant. The fixed parts are what the sentence and the drawer agree on; the timestamp is what
  // moves with the load.
  const pinned = sampleClip(new Date("2026-01-17T14:05:33Z"));
  assert.equal(pinned.game, "Minecraft");
  assert.equal(pinned.username, "username");
  assert.equal(pinned.title, "Best clip title ever");
  assert.equal(pinned.date, "2026-01-17T14:05:33.000Z");

  // With no argument it takes the current instant, and it always spells the zone. Without the
  // trailing `Z`, `new Date` reads it as the machine's local time and the same instant names
  // differently on a laptop and in CI's UTC container — which is how the painted filename used to
  // drift between the two.
  const now = sampleClip();
  assert.match(now.date, /(?:Z|[+-]\d{2}:\d{2})$/, "the date must state its zone");
  assert.ok(Math.abs(new Date(now.date).getTime() - Date.now()) < 5_000, "…and it's the current instant");
});
