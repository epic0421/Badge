// Where new clips go in the grid, in one place, because both ends of the app have to agree on it.
//
// The server owns the grid, so it decides this for real. But the page holds its own copy of the grid
// while it's drawing, and a job that adds a long paste a handful at a time lands those handfuls in the
// grid in an order the page has to reproduce — otherwise the tiles jump around as the paste arrives,
// and a page that re-reads the grid after a lookup finds its cards in a different order than it drew
// them.
//
// So the rule is a function rather than a line at each call site. It's deliberately about *ends* and a
// *cursor*, never a numeric index: an index is a claim about a grid this caller may not be looking at,
// and two callers holding different views of the grid is the normal case here, not the exception.

/**
 * Returns a new list with `items` placed in it.
 *
 * `after` is a key, and it wins when it's present: the new items go immediately behind that one. That's
 * what lets a job add a paste in runs and keep the runs in order — each run goes behind the last clip
 * of the run before it, instead of above it, which would put the whole paste in reverse.
 *
 * A key that isn't in the list falls back to `at`, which is the honest answer: the thing the caller
 * wanted to sit behind is gone (the user removed it), and guessing where it *used* to be would be
 * inventing a position.
 *
 * @template T
 * @param {T[]} list
 * @param {(item: T) => string} keyOf
 * @param {T[]} items
 * @param {{ at?: "start" | "end", after?: string }} [options]
 * @returns {T[]}
 */
export function insertAt(list, keyOf, items, { at = "end", after = "" } = {}) {
  if (!items.length) return list;

  const anchor = after ? list.findIndex((item) => keyOf(item) === after) : -1;
  if (anchor >= 0) return [...list.slice(0, anchor + 1), ...items, ...list.slice(anchor + 1)];
  return at === "start" ? [...items, ...list] : [...list, ...items];
}
