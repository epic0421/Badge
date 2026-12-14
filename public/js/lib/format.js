// @ts-check
// Tiny display helpers with no DOM dependency, so both the UI and the tests can use them.

// Sizes live in shared/ because the server writes them into the first paint of the summary line and
// the Download button, and a page that paints "13 MB" before the script replaces it with "12.9 MB"
// is a page that just resized its own toolbar. Re-exported here so every caller keeps importing from
// one obvious place. Relative, not the `@shared/` import-map specifier, so `node --test` can load it.
export { formatBytes } from "../../../shared/boot-state.js";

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

// Same reasoning as `shortDate`, and the same reason it's not just `shortDate` with a time added: a
// card foot is narrow, and "in 11 months" is more useful than "on 12 March".
const shortDateTime = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
});

/**
 * A date with the time of day, for marks that age on the scale of hours rather than years — "refused,
 * last tried Mar 4, 09:30". "" when missing or unparseable, like `formatDate`.
 *
 * @param {string | number | Date | null | undefined} value
 * @returns {string}
 */
export function formatDateTime(value) {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return shortDateTime.format(date);
}
