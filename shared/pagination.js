// @ts-check

/** Rows per page in both lists. */
export const PAGE_SIZE = 12;

/**
 * Return the first, last, and current page's nearby slots, with null for an ellipsis.
 *
 * @param {number} current
 * @param {number} pageCount
 * @returns {(number | null)[]}
 */
export function pageSlots(current, pageCount) {
  const wanted = new Set([0, pageCount - 1, current - 2, current - 1, current, current + 1, current + 2]);
  /** @type {(number | null)[]} */
  const slots = [];
  let previous = -2;
  for (let index = 0; index < pageCount; index += 1) {
    if (!wanted.has(index)) continue;
    if (slots.length && index - previous > 1) slots.push(null);
    slots.push(index);
    previous = index;
  }
  return slots;
}
