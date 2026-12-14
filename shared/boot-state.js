// The handful of things the page cannot wait for the first API response to learn.
//
// `index.html` is served before any JavaScript runs, so whatever it says about the links box, the
// filename template and the queue is what the browser paints first. When the module script finally
// arrives — a second later on a slow connection — the renderer writes its own version of the same
// facts, and every difference between the two is a visible jump: the box grows as the saved draft
// fills it, the template line appears and pushes the queue down, the summary line materialises.
// Measured on a populated queue, that one frame of disagreement accounted for a layout-shift score
// of 0.08, which is Chromium's entire "good" budget spent on a page refresh.
//
// So the server answers the questions it can already answer, and this module is where both sides
// agree on the answers. It is deliberately pure: it takes the draft text, the filename settings and
// the queue cards as arguments and returns strings, which is what lets the server render them into
// HTML and the browser to assert against the same code.
//
// Relative imports, not the `@shared/` import-map specifiers: this file is loaded by the browser, by
// the server, and by `node --test`, and only the relative form works in all three.
import { buildFilename } from "./filename.js";

/**
 * The clip the template line and the drawer's preview describe.
 *
 * Exported because the drawer needs it too — two copies of a sample clip is how the sentence under
 * the queue and the preview inside the drawer drift apart. Its date is the moment it's asked for, so
 * the preview shows the date and time a clip saved *right now* would be given — which is the thing a
 * user is really checking the template against.
 *
 * Pass `date` to name it at a specific instant; the tests do, so they can assert an exact string.
 *
 * The instant is always spelled with an explicit zone (`toISOString` ends in `Z`). A zone-less string
 * like `2026-01-17T14:05:33` is read as the machine's local time, so the same instant would name
 * differently on a Los Angeles box and a UTC container. With the zone spelled out, the name only ever
 * moves when the caller's `timeZone` argument does, which is the whole point.
 */
export function sampleClip(date = new Date()) {
  return {
    game: "Minecraft",
    username: "username",
    title: "Best clip title ever",
    date: date.toISOString(),
  };
}

/** The links box as shipped, and the smallest it ever gets. */
export const MIN_LINK_ROWS = 5;

/**
 * How many rows the links box should occupy for `text`.
 *
 * The box is sized by its `rows` attribute and nothing else: it never scrolls vertically and never
 * wraps (`white-space: nowrap`), so its height is exactly `rows` lines of text. That is what makes
 * it usable from the server, which can count the newlines in the saved draft without measuring
 * anything.
 *
 * Setting `style.height` from `scrollHeight` instead — which is what this used to do — produced the
 * same height to within two pixels, but only after the script had run, so every refresh resized the
 * box once and everything below it moved with it.
 */
export function linkRows(text) {
  const lines = String(text ?? "").split("\n").length;
  return Math.max(MIN_LINK_ROWS, lines);
}

/**
 * The filename the sample clip would produce, or `""` when there is nothing to say.
 *
 * `timeZone` is the caller's problem on purpose. The server only knows its own zone; the browser
 * knows the user's. When they disagree the sentence is off by an hour or a day — which is what the
 * client-side renderer was on its own, and the client still corrects it once its own settings
 * arrive. The correction changes digits, never length, so it costs no layout.
 *
 * `date` pins the sample clip to one instant. The server passes the instant it stamps into the page
 * (see `src/http/boot-state.js`), and the browser reads that same instant back out of the page, so
 * the sentence the server paints and the one the renderer replaces it with name the same minute and
 * second. Left to their own clocks they would drift by however long the load took, and the seconds
 * would visibly tick — the one flicker a line of pure text can still cause.
 */
export function templateExample(settings, timeZone, date) {
  if (!settings) return "";
  const name = buildFilename(sampleClip(date), settings, timeZone);
  return name === "clip" ? "" : name;
}

/**
 * A card's final size, or 0 while it is still unknown.
 *
 * Both sides of the page call this. The server's cards name the fields `size` and `probed`; the
 * browser renames them `sizeBytes`/`sizeProbed` when it adopts the list. Accepting both spellings is
 * what lets `render.js` build these sentences with this file rather than keeping a second copy of the
 * rules — and a second copy is how the two drifted: the server painted `Download` over an empty queue
 * while the renderer wrote `Download 0 clips`, and the button grew 48 pixels on every blank refresh.
 */
function finalSize(clip) {
  const bytes = clip?.sizeBytes ?? clip?.size ?? 0;
  // A size is final when it was settled as probed, or when there's a number to show. The second half
  // matters: a card can hold a size that was never marked probed, and holding that back would make
  // the server's first paint and the renderer's later one disagree about a total they both have.
  const settled = clip?.sizeProbed === true || clip?.probed === true || bytes > 0;
  return settled ? bytes : 0;
}

/** True while `clip`'s size is still owed. */
function stillCounting(clip) {
  const bytes = clip?.sizeBytes ?? clip?.size ?? 0;
  return !(clip?.sizeProbed === true || clip?.probed === true || bytes > 0);
}

/**
 * The summary line above the queue: `"15 clips · about 13 MB"`, `"Nothing queued"`, or `""`.
 *
 * `cards` are queue cards in either spelling (see `finalSize`). The byte clause is left off while any
 * clip is still unprobed, because a total that is about to grow is worse than no total.
 */
export function summaryLine(cards, doneCount = 0) {
  const list = Array.isArray(cards) ? cards : [];
  const queued = list.length;
  const failed = list.filter((clip) => clip?.failed === true).length;
  const parts = [`${queued.toLocaleString("en-US")} clip${queued === 1 ? "" : "s"}`];

  const counting = list.some(stillCounting);
  const totalSize = list.reduce((sum, clip) => sum + finalSize(clip), 0);
  if (!counting && totalSize > 0) parts.push(`about ${formatBytes(totalSize)}`);
  if (failed > 0) parts.push(`${failed} failed`);

  return queued ? parts.join(" · ") : doneCount ? "Nothing queued" : "";
}

/**
 * The Download button's label: `"Download"`, `"Download 1 clip"`, `"Download 12 clips · 45 MB"`.
 *
 * The size clause rides on the button rather than the summary line because it is the thing the click
 * is about — and because the summary line is already taken by the whole queue, which is a different
 * number the moment anything is deselected.
 */
export function downloadLabel(cards) {
  const list = Array.isArray(cards) ? cards : [];
  const chosen = list.filter((clip) => clip?.selected !== false);
  if (chosen.length === 0) return "Download";

  const chosenSize = chosen.reduce((sum, clip) => sum + finalSize(clip), 0);
  const chosenCounting = chosen.some(stillCounting);
  const sizeClause = chosen.length && !chosenCounting && chosenSize ? ` · ${formatBytes(chosenSize)}` : "";
  return (chosen.length === 1 ? "Download 1 clip" : `Download ${chosen.length} clips`) + sizeClause;
}

/**
 * A human-readable size (or rate, since a rate is just bytes per second).
 *
 * Anything under one byte is reported as "0 B". That guard matters: without it a smoothed download
 * rate of 0.4 B/s picks units[-1] and prints "410 undefined" in the progress line.
 *
 * Lives here rather than in the browser's `lib/format.js` because the server has to write the same
 * strings into the first paint. One copy, so the sentence the page paints and the sentence the
 * renderer replaces it with are the same sentence.
 *
 * @param {number} bytes
 * @returns {string}
 */
export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 1) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  const index = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const value = bytes / 1024 ** index;
  return `${value >= 10 || index === 0 ? Math.round(value) : value.toFixed(1)} ${units[index]}`;
}
