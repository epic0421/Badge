// File names are built from parts (game, uploader, title, date, time).
// The Advanced panel lets you drag the tiles to reorder them, click one to include/exclude it,
// and pick a date format. At least one part always stays on.

// Relative, not the "@shared/" import-map specifier: this module is also loaded directly by
// `node --test`, and Node has no import map. The relative path resolves to /shared/... in the page
// and to <repo>/shared/... in Node, so both ends still load the same file.
import { MAX_STEM_BYTES, truncateToBytes, utf8Bytes } from "../../../shared/filename-limit.js";

const pad2 = (number) => String(number).padStart(2, "0");

// "league of legends" -> "League Of Legends" (also used for the on-screen game chip).
//
// `\b\w` is the obvious pattern and it is wrong: `\w` is ASCII-only while `\b` counts every
// non-ASCII letter as a boundary, so "pokémon" came out "PokéMon" and "joão" came out "JoãO".
//
// Capitalising every letter that follows a non-letter fixes that but is still wrong: an apostrophe
// is a non-letter, so "assassin's creed" became "Assassin'S Creed" and "don't" became "Don'T".
// The lookbehind says a letter is word-initial unless it follows a letter/number/mark, *or* unless
// it follows a letter and an apostrophe — so a contraction keeps its lowercase tail.
//
// That rule reads an elision as a contraction too: "l'epic" becomes "L'epic", not "L'Epic". There's
// no way to tell "don" + "'t" from "l" + "'epic" without a dictionary, and game names are full of
// the first ("assassin's creed", "garry's mod", "don't starve") and nearly empty of the second.
export const titleCase = (text) => text.replace(/(?<![\p{L}\p{N}\p{M}]|\p{L}['’])\p{L}/gu, (letter) => letter.toUpperCase());

/**
 * Turn a raw value into a safe filename fragment: spaces to hyphens, drop odd characters.
 *
 * "Letters and numbers" means every script, not just ASCII — a Japanese title is a real title, and
 * stripping anything outside a-zA-Z used to save "João" as "Joo" and a title written entirely in
 * Japanese as nothing at all. Marks (`\p{M}`) are kept so a name written with combining accents
 * survives; a leading one is dropped, since a file that starts with an orphaned accent is unreadable
 * in every file browser.
 */
const clean = (text) =>
  text
    .replace(/\s+/g, "-")
    .replace(/[^\p{L}\p{N}\p{M}-]/gu, "")
    .replace(/^[-\p{M}]+/u, "");

// Date formats the user can pick. `label` is the standard format pattern shown in the menu; `build` makes the fragment.
export const DATE_FORMATS = {
  iso: { label: "YYYY-MM-DD", placeholder: "0000-00-00", build: (d) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}` },
  compact: { label: "YYYYMMDD", placeholder: "00000000", build: (d) => `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}` },
  dmy: { label: "DD-MM-YYYY", placeholder: "00-00-0000", build: (d) => `${pad2(d.getDate())}-${pad2(d.getMonth() + 1)}-${d.getFullYear()}` },
  mdy: { label: "MM-DD-YYYY", placeholder: "00-00-0000", build: (d) => `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}-${d.getFullYear()}` },
  dotted: { label: "DD.MM.YYYY", placeholder: "00.00.0000", build: (d) => `${pad2(d.getDate())}.${pad2(d.getMonth() + 1)}.${d.getFullYear()}` },
};
export const DEFAULT_DATE_FORMAT = "iso";

// Time fragment (dots keep it filename-safe), with a placeholder when there's no known time.
function timeFragment(value) {
  const date = new Date(value); // shown in your local timezone
  if (isNaN(date)) return "00.00.00";
  return `${pad2(date.getHours())}.${pad2(date.getMinutes())}.${pad2(date.getSeconds())}`;
}

// Date fragment in the currently selected format.
function dateFragment(value) {
  const format = DATE_FORMATS[dateFormat] || DATE_FORMATS[DEFAULT_DATE_FORMAT];
  const date = new Date(value);
  return isNaN(date) ? format.placeholder : format.build(date);
}

// Every part the user can drop into a filename, in default order. `trimmable` marks the parts whose
// text comes from the clip and so can be arbitrarily long: when a name has to be shortened, those are
// the parts that lose characters, never the date or the time.
export const PARTS = {
  game: { label: "Game", trimmable: true, build: (clip) => clean(titleCase(clip.game || "")) },
  username: { label: "Uploader", trimmable: true, build: (clip) => clean(clip.username || "") },
  title: { label: "Title", trimmable: true, build: (clip) => clean(clip.title || "") },
  date: { label: "Date", build: (clip) => dateFragment(clip.date) },
  time: { label: "Time", build: (clip) => timeFragment(clip.date) },
};

const ALL_PARTS = Object.keys(PARTS);
export const DEFAULT_ORDER = [...ALL_PARTS];

// Object.hasOwn, not `in`: `"constructor" in PARTS` is true through the prototype chain, so a
// stray key would otherwise be accepted and then blow up when its `.build` is read.
const isPart = (part) => typeof part === "string" && Object.hasOwn(PARTS, part);
const isFormat = (format) => typeof format === "string" && Object.hasOwn(DATE_FORMATS, format);

const STORAGE_KEY = "medal.filenameParts";

// `order` is the left-to-right tile order; `enabled` is which parts appear; `dateFormat` is the chosen style.
let order = [...DEFAULT_ORDER];
let enabled = new Set(ALL_PARTS);
let dateFormat = DEFAULT_DATE_FORMAT;
load();

function load() {
  let saved;
  try {
    saved = JSON.parse(localStorage.getItem(STORAGE_KEY));
  } catch {
    return; // no/bad storage: keep the defaults
  }
  if (!saved || typeof saved !== "object") return;

  if (
    Array.isArray(saved.order) &&
    saved.order.length === ALL_PARTS.length &&
    saved.order.every(isPart) &&
    ALL_PARTS.every((part) => saved.order.includes(part))
  ) {
    order = [...saved.order];
  }
  if (Array.isArray(saved.enabled) && saved.enabled.length && saved.enabled.every(isPart)) {
    enabled = new Set(saved.enabled);
  }
  if (typeof saved.dateFormat === "string" && isFormat(saved.dateFormat)) {
    dateFormat = saved.dateFormat;
  }
}

function persist() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ order, enabled: [...enabled], dateFormat }));
  } catch {
    // Saving is best-effort; the in-memory state still applies this session.
  }
}

export const getOrder = () => [...order];
export const isEnabled = (part) => enabled.has(part);
export const enabledCount = () => enabled.size;
export const getDateFormat = () => dateFormat;

// Tiles sit in a row, so "before" means dropping on the left half of the target. Measured from
// the tile's own box rather than `offsetX`, which is relative to whatever the cursor is over —
// the grip or the label inside the tile — so half the tile reported the wrong side.
export function isBeforeMidpoint(event, tile) {
  return event.clientX - tile.getBoundingClientRect().left < tile.offsetWidth / 2;
}

// Move `dragged` to sit before/after `target` in the order.
export function movePart(dragged, target, before) {
  if (dragged === target || !isPart(dragged) || !isPart(target)) return;
  order = order.filter((part) => part !== dragged);
  const index = order.indexOf(target);
  order.splice(before ? index : index + 1, 0, dragged);
  persist();
}

// Toggle one part on/off. Refuses to switch off the last remaining part. Returns true if it changed.
export function togglePart(part) {
  if (!isPart(part)) return false;
  if (enabled.has(part)) {
    if (enabled.size === 1) return false; // keep at least one on
    enabled.delete(part);
  } else {
    enabled.add(part);
  }
  persist();
  return true;
}

export function setDateFormat(format) {
  if (!isFormat(format)) return;
  dateFormat = format;
  persist();
}

export function resetParts() {
  order = [...DEFAULT_ORDER];
  enabled = new Set(ALL_PARTS);
  dateFormat = DEFAULT_DATE_FORMAT;
  persist();
}

/**
 * Join the enabled parts (in tile order, skipping any that come out empty) into a filename stem.
 *
 * The stem is bounded in *bytes*, because that's what the filesystem counts: 255 bytes is the hard
 * limit on a single path component, and a name over it fails the final rename with ENAMETOOLONG —
 * which, since the clip is written to a temp file first, means losing a clip that had already
 * finished downloading.
 *
 * When the parts don't fit, the long text gives way and the date and time don't. Slicing the joined
 * name instead was the old behaviour, and with the default order it cut the timestamp off the end, so
 * a long title cost the user the part of the name that actually distinguishes two clips.
 */
export function makeFilename(clip) {
  const pieces = order
    .filter((part) => enabled.has(part))
    .map((part) => ({ part, text: PARTS[part].build(clip) }))
    .filter((piece) => piece.text);
  if (!pieces.length) return "clip";

  const flexible = pieces.filter((piece) => PARTS[piece.part].trimmable);
  if (!flexible.length) return truncateToBytes(pieces.map((p) => p.text).join("_"), MAX_STEM_BYTES);

  const fixedBytes = pieces
    .filter((piece) => !PARTS[piece.part].trimmable)
    .reduce((sum, piece) => sum + utf8Bytes(piece.text), 0);
  // Every piece costs a separator; a piece trimmed to nothing is dropped and gives its separator
  // back, so reserving one per piece can only ever over-reserve.
  const budget = MAX_STEM_BYTES - (pieces.length - 1) - fixedBytes;

  const shares = shareBytes(flexible.map((piece) => utf8Bytes(piece.text)), budget);
  flexible.forEach((piece, index) => {
    piece.text = truncateToBytes(piece.text, shares[index]);
  });

  return pieces
    .filter((piece) => piece.text)
    .map((piece) => piece.text)
    .join("_");
}

/**
 * Splits `budget` bytes between `lengths` as evenly as possible, without ever giving a piece more
 * than it needs.
 *
 * The shortest pieces are served first: whatever they don't use is handed to the longer ones, so a
 * short uploader name doesn't waste a third of the allowance while the title gets chopped. The shares
 * never sum to more than `budget`.
 */
function shareBytes(lengths, budget) {
  const shares = new Array(lengths.length).fill(0);
  if (budget <= 0) return shares;

  const bySize = lengths.map((bytes, index) => ({ bytes, index })).sort((a, b) => a.bytes - b.bytes);
  let left = budget;
  for (const [rank, piece] of bySize.entries()) {
    const share = Math.floor(left / (bySize.length - rank));
    shares[piece.index] = Math.min(piece.bytes, share);
    left -= shares[piece.index];
  }
  return shares;
}
