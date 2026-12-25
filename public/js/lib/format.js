// @ts-check

export { formatBytes } from "../../../shared/boot-state.js";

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
