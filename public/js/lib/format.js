// @ts-check
// Tiny display helpers with no DOM dependency, so both the UI and the tests can use them.

/**
 * A human-readable size (or rate, since a rate is just bytes per second).
 *
 * Anything under one byte is reported as "0 B". That guard matters: without it a smoothed
 * download rate of 0.4 B/s picks units[-1] and prints "410 undefined" in the progress line.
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

// One shared formatter for the short, locale-specific date. Building an Intl formatter is
// comparatively costly, so we make it once and reuse it for every card.
const shortDate = new Intl.DateTimeFormat(undefined, { year: "numeric", month: "numeric", day: "numeric" });

/**
 * A clip's upload date in the viewer's own locale and timezone (e.g. `1/9/2024` in en-US,
 * `09/01/2024` in en-GB, `9.1.2024` in de-DE), or "" when it's missing or unparseable.
 *
 * `Intl.DateTimeFormat` with an undefined locale uses the browser's locale, which is the
 * closest a web page can get to the OS date format — browsers deliberately don't expose the
 * user's custom "short date" pattern. The stored date is a UTC ISO string, but it's shown in
 * local calendar parts, matching how a saved file's modified date is stamped in the user's zone.
 *
 * @param {string | number | Date | null | undefined} value
 * @returns {string}
 */
export function formatDate(value) {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return shortDate.format(date);
}
