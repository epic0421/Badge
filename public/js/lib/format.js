// @ts-check

export { formatBytes } from "../../../shared/boot-state.js";

const shortDate = new Intl.DateTimeFormat(undefined, { year: "numeric", month: "numeric", day: "numeric" });

/**
 * Format a clip date in the browser locale, or return an empty string for invalid input.
 *
 * @param {string | number | Date | null | undefined} value
 * @returns {string}
 */
export function formatDate(value) {
  if (value == null || value === "") return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return shortDate.format(date);
}
