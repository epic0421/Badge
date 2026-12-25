// @ts-check

/**
 * Split a filter into lowercase terms.
 *
 * @param {unknown} value
 * @returns {string[]}
 */
export function parseFilter(value) {
  return String(value ?? "").trim().toLowerCase().split(/\s+/).filter(Boolean);
}

/**
 * Match every term against the clip title.
 *
 * @param {{ title?: string } | null | undefined} clip
 * @param {string[]} terms
 * @returns {boolean}
 */
export function matchesFilter(clip, terms) {
  if (!terms.length) return true;
  const title = String(clip?.title ?? "").toLowerCase();
  return terms.every((term) => title.includes(term));
}
