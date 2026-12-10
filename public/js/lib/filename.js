// File names are built from parts (game, uploader, title, date, time).
// The Advanced panel lets you drag the tiles to reorder them, click one to include/exclude it,
// and pick a date format. At least one part always stays on.

const pad2 = (number) => String(number).padStart(2, "0");

// "league of legends" -> "League Of Legends" (also used for the on-screen game chip).
export const titleCase = (text) => text.replace(/\b\w/g, (letter) => letter.toUpperCase());

// Turn a raw value into a safe filename fragment: spaces to hyphens, drop odd characters.
const clean = (text) => text.replace(/\s+/g, "-").replace(/[^a-zA-Z0-9-]/g, "");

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

// Every part the user can drop into a filename, in default order.
export const PARTS = {
  game: { label: "Game", build: (clip) => clean(titleCase(clip.game || "")) },
  username: { label: "Uploader", build: (clip) => clean(clip.username || "") },
  title: { label: "Title", build: (clip) => clean(clip.title || "") },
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

// Join the enabled parts (in tile order, skipping any that come out empty) into a filename stem.
export function makeFilename(clip) {
  const pieces = order
    .filter((part) => enabled.has(part))
    .map((part) => PARTS[part].build(clip))
    .filter(Boolean);
  return (pieces.join("_") || "clip").slice(0, 196);
}
