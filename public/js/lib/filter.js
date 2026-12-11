// @ts-check
// Title matching for the collection's filter box.
//
// Split out from ui.js purely so the rules can be tested without a DOM — the rest of the filter
// (rendering, paging) is all presentation.

/**
 * The typed filter, split into the words that all have to appear. Empty input means no filter,
 * which matches everything.
 *
 * @param {unknown} value
 * @returns {string[]}
 */
export function parseFilter(value) {
  return String(value ?? "").trim().toLowerCase().split(/\s+/).filter(Boolean);
}

/**
 * True when every word in `terms` appears in the clip's title, in any order.
 *
 * Titles only: the box is for finding a clip you remember the name of. Matching the game or
 * uploader too would mean typing a game name and getting half the collection back.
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
