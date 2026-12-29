// @ts-check

export const MAX_CARDS = 5_000;

/**
 * Whether a value is a usable byte count. Sizes must be nonnegative safe integers; this rejects
 * fractional, infinite, and precision-losing values before they reach summaries or download planning.
 *
 * @param {unknown} value
 * @returns {value is number}
 */
export function isValidSize(value) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
