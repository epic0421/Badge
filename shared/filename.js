// @ts-check

import { MAX_STEM_BYTES, truncateToBytes, utf8Bytes } from "./filename-limit.js";
import { resolveTimeZone, UTC, zonedParts } from "./timezone.js";

/**
 * Turn a raw value into a safe filename fragment: spaces to hyphens, drop odd characters.
 *
 * "Letters and numbers" means every script, not just ASCII: a Japanese title is a real title, and an
 * ASCII-only whitelist would save "João" as "Joo" and a title written entirely in Japanese as nothing
 * at all. Marks (`\p{M}`) are kept so a name written with combining accents survives; a leading one is
 * dropped, since a file that starts with an orphaned accent is unreadable in every file browser.
 *
 * @param {string} text
 */
export const clean = (text) =>
  text
    .replace(/\s+/g, "-")
    .replace(/[^\p{L}\p{N}\p{M}-]/gu, "")
    .replace(/^[-\p{M}]+/u, "");

/**
 * Capitalizes Unicode word-initial letters while preserving apostrophe contractions. The lookbehind
 * handles non-ASCII letters and avoids turning names such as "assassin's creed" into "Assassin'S Creed".
 *
 * @param {string} text
 */
export const titleCase = (text) => text.replace(/(?<![\p{L}\p{N}\p{M}]|\p{L}['’])\p{L}/gu, (letter) => letter.toUpperCase());

/**
 * The date fragments the user can pick.
 *
 * `label` is the pattern shown in the menu and `placeholder` is what the part becomes when the clip
 * has no usable date — a name is never allowed to contain "NaN". `build` reads the calendar fields
 * for the zone the clip is being named in (see ./timezone.js) rather than a `Date`'s own, because a
 * `Date` only knows the machine's zone and the server's is not the user's.
 */
export const DATE_FORMATS = {
  iso: { label: "YYYY-MM-DD", placeholder: "0000-00-00", build: (/** @type {any} */ p) => `${p.year}-${p.month}-${p.day}` },
  compact: { label: "YYYYMMDD", placeholder: "00000000", build: (/** @type {any} */ p) => `${p.year}${p.month}${p.day}` },
  dmy: { label: "DD-MM-YYYY", placeholder: "00-00-0000", build: (/** @type {any} */ p) => `${p.day}-${p.month}-${p.year}` },
  mdy: { label: "MM-DD-YYYY", placeholder: "00-00-0000", build: (/** @type {any} */ p) => `${p.month}-${p.day}-${p.year}` },
  dotted: { label: "DD.MM.YYYY", placeholder: "00.00.0000", build: (/** @type {any} */ p) => `${p.day}.${p.month}.${p.year}` },
};
export const DEFAULT_DATE_FORMAT = "iso";

/**
 * Every part the user can drop into a filename, in default order. `trimmable` marks the parts whose
 * text comes from the clip and so can be arbitrarily long: when a name has to be shortened, those are
 * the parts that lose characters, never the date or the time.
 */
export const PARTS = {
  game: { label: "Game", trimmable: true, build: (/** @type {any} */ clip) => clean(titleCase(clip.game || "")) },
  username: { label: "Uploader", trimmable: true, build: (/** @type {any} */ clip) => clean(clip.username || "") },
  title: { label: "Title", trimmable: true, build: (/** @type {any} */ clip) => clean(clip.title || "") },
  date: { label: "Date", trimmable: false, build: (/** @type {any} */ clip, /** @type {any} */ ctx) => dateFragment(clip.date, ctx.dateFormat, ctx.timeZone) },
  time: { label: "Time", trimmable: false, build: (/** @type {any} */ clip, /** @type {any} */ ctx) => timeFragment(clip.date, ctx.timeZone) },
};

export const ALL_PARTS = Object.keys(PARTS);
export const DEFAULT_ORDER = [...ALL_PARTS];

/**
 * The settings a server with nothing stored answers with, and what Reset sends.
 *
 * One object rather than three loose exports: it's the shape the store holds, the shape the route
 * validates, and the shape `buildFilename` reads, and a default that has to be assembled at each call
 * site is a default that eventually differs in one of them.
 */
export const DEFAULT_SETTINGS = Object.freeze({
  order: Object.freeze([...ALL_PARTS]),
  enabled: Object.freeze([...ALL_PARTS]),
  dateFormat: DEFAULT_DATE_FORMAT,
});

/**
 * Date fragment in the chosen format, for the zone the clip is being named in.
 *
 * @param {unknown} value
 * @param {string} formatKey
 * @param {string} timeZone
 */
function dateFragment(value, formatKey, timeZone) {
  const format = DATE_FORMATS[/** @type {keyof typeof DATE_FORMATS} */ (formatKey)] ?? DATE_FORMATS[DEFAULT_DATE_FORMAT];
  const date = toValidDate(value);
  return date ? format.build(zonedParts(date, timeZone)) : format.placeholder;
}

/**
 * Time fragment (dots keep it filename-safe), with a placeholder when there's no known time.
 *
 * @param {unknown} value
 * @param {string} timeZone
 */
function timeFragment(value, timeZone) {
  const date = toValidDate(value);
  if (!date) return "00.00.00";
  const p = zonedParts(date, timeZone);
  return `${p.hour}.${p.minute}.${p.second}`;
}

/** @param {unknown} value @returns {Date | null} */
function toValidDate(value) {
  if (value == null) return null;
  const date = value instanceof Date ? value : new Date(/** @type {any} */ (value));
  return Number.isNaN(date.getTime()) ? null : date;
}

/** @param {unknown} part @returns {boolean} */
export const isPart = (part) => typeof part === "string" && Object.hasOwn(PARTS, part);
/** @param {unknown} format @returns {boolean} */
export const isFormat = (format) => typeof format === "string" && Object.hasOwn(DATE_FORMATS, format);

/**
 * @typedef {{ readonly order: readonly string[], readonly enabled: readonly string[], dateFormat: string }} FilenameSettings
 */

/**
 * Validates settings shared by the store and browser: `order` contains every part exactly once,
 * `enabled` contains known, non-repeated parts, and `dateFormat` is supported. Returns null otherwise.
 *
 * @param {unknown} raw
 * @returns {FilenameSettings | null}
 */
export function normalizeSettings(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const { order, enabled, dateFormat } = /** @type {any} */ (raw);

  if (!Array.isArray(order) || order.length !== ALL_PARTS.length) return null;
  if (!order.every(isPart)) return null;
  if (new Set(order).size !== ALL_PARTS.length) return null;

  if (!Array.isArray(enabled) || enabled.length === 0) return null;
  if (!enabled.every(isPart)) return null;
  if (new Set(enabled).size !== enabled.length) return null;

  if (!isFormat(dateFormat)) return null;

  return { order: [...order], enabled: [...enabled], dateFormat };
}

/**
 * Whether `raw` is acceptable, and why not in a sentence.
 *
 * The store's write path needs the sentence — a `400` that only says "invalid" leaves a caller with
 * nothing to fix. The reasons are phrased as what's wrong with the body, not as internal rules.
 *
 * @param {unknown} raw
 * @returns {{ ok: true, settings: FilenameSettings } | { ok: false, message: string }}
 */
export function validateSettings(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, message: 'Expected a JSON body like {"order":[…],"enabled":[…],"dateFormat":"iso"}.' };
  }
  const { order, enabled, dateFormat } = /** @type {any} */ (raw);

  if (!Array.isArray(order)) {
    return { ok: false, message: `"order" must be a list of the ${ALL_PARTS.length} parts.` };
  }
  if (order.length !== ALL_PARTS.length || new Set(order).size !== ALL_PARTS.length || !order.every(isPart)) {
    return { ok: false, message: `"order" must list every part — ${ALL_PARTS.join(", ")} — exactly once.` };
  }
  if (!Array.isArray(enabled)) {
    return { ok: false, message: '"enabled" must be a list of the parts to include.' };
  }
  if (enabled.length === 0) {
    return { ok: false, message: '"enabled" must name at least one part — a name with no parts is a file called ".mp4".' };
  }
  if (!enabled.every(isPart) || new Set(enabled).size !== enabled.length) {
    return { ok: false, message: `"enabled" must name real parts — ${ALL_PARTS.join(", ")} — with none repeated.` };
  }
  if (!isFormat(dateFormat)) {
    return { ok: false, message: `"dateFormat" must be one of: ${Object.keys(DATE_FORMATS).join(", ")}.` };
  }

  return { ok: true, settings: /** @type {FilenameSettings} */ (normalizeSettings(raw)) };
}

/**
 * The settings with `dragged` moved to sit before/after `target`.
 *
 * Tiles sit in a row, so "before" means dropping on the left half of the target. Returns a new
 * object; the settings the panel holds are never mutated, which is what lets a failed write put the
 * panel back to the last stored value by holding on to the old object.
 *
 * @param {FilenameSettings} settings
 * @param {string} dragged
 * @param {string} target
 * @param {boolean} before
 * @returns {FilenameSettings}
 */
export function withMovedPart(settings, dragged, target, before) {
  if (dragged === target || !isPart(dragged) || !isPart(target)) return settings;
  const order = settings.order.filter((part) => part !== dragged);
  const index = order.indexOf(target);
  order.splice(before ? index : index + 1, 0, dragged);
  return { ...settings, order };
}

/**
 * The settings with `part` switched, or null when that would leave no parts on.
 *
 * @param {FilenameSettings} settings
 * @param {string} part
 * @returns {FilenameSettings | null}
 */
export function withToggledPart(settings, part) {
  if (!isPart(part)) return null;
  const on = settings.enabled.includes(part);
  if (on && settings.enabled.length === 1) return null;
  return { ...settings, enabled: on ? settings.enabled.filter((p) => p !== part) : [...settings.enabled, part] };
}

/**
 * The settings with a different date format, or null when the format isn't one.
 *
 * @param {FilenameSettings} settings
 * @param {string} format
 * @returns {FilenameSettings | null}
 */
export function withDateFormat(settings, format) {
  return isFormat(format) ? { ...settings, dateFormat: format } : null;
}

/**
 * Joins enabled parts in tile order, skipping empty pieces. The stem is bounded in bytes to avoid
 * ENAMETOOLONG; when space is tight, long text yields before the date and time.
 *
 * @param {any} clip
 * @param {FilenameSettings} [settings]
 * @param {string} [timeZone] An IANA zone name; anything unusable names the clip in UTC.
 * @returns {string}
 */
export function buildFilename(clip, settings = DEFAULT_SETTINGS, timeZone = UTC) {
  const order = Array.isArray(settings?.order) ? settings.order : DEFAULT_ORDER;
  const enabled = Array.isArray(settings?.enabled) ? settings.enabled : DEFAULT_ORDER;
  const on = new Set(enabled.filter(isPart));
  const ctx = {
    dateFormat: isFormat(settings?.dateFormat) ? settings.dateFormat : DEFAULT_DATE_FORMAT,
    timeZone: resolveTimeZone(timeZone),
  };

  const pieces = order
    .filter((part) => on.has(part))
    .map((part) => ({ part, text: PARTS[/** @type {keyof typeof PARTS} */ (part)].build(clip, ctx) }))
    .filter((piece) => piece.text);
  if (!pieces.length) return "clip";

  const flexible = pieces.filter((piece) => PARTS[/** @type {keyof typeof PARTS} */ (piece.part)].trimmable);
  if (!flexible.length) return truncateToBytes(pieces.map((p) => p.text).join("_"), MAX_STEM_BYTES);

  const fixedBytes = pieces
    .filter((piece) => !PARTS[/** @type {keyof typeof PARTS} */ (piece.part)].trimmable)
    .reduce((sum, piece) => sum + utf8Bytes(piece.text), 0);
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
 *
 * @param {number[]} lengths
 * @param {number} budget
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

