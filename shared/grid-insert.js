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

/**
 * Returns a new list with the cards named by `keys` shuffled into the order `orderedKeys` gives, and
 * how many actually moved.
 *
 * Only the named cards move, and only into the slots they already occupy: everything else in the list
 * stays exactly where it is. That's what makes it safe to apply to a grid the user has been working
 * in — a reorder can't steal a tile from somewhere else, and a card this caller didn't add can't be
 * dragged along with the ones it did.
 *
 * A key in `keys` that isn't in the list is simply not one of the slots, and a slot whose card isn't
 * in `orderedKeys` sorts to the front of the group (`?? 0`) rather than vanishing. Both are the
 * ordinary case rather than an error: a clip the grid already held isn't one the caller contributed,
 * and a card the user removed mid-read isn't coming back.
 *
 * Copy-on-write, like `insertAt`: `list` is never mutated, and is handed straight back when nothing
 * moved, so a caller can assign the result unconditionally and a caller that skipped a no-op reorder
 * can tell it did.
 *
 * @template T
 * @param {T[]} list
 * @param {(item: T) => string} keyOf
 * @param {Set<string> | string[]} keys the cards to reorder
 * @param {string[]} orderedKeys the order to lay them in
 * @returns {{ list: T[], moved: number }}
 */
export function reorderSlots(list, keyOf, keys, orderedKeys) {
  const wanted = keys instanceof Set ? keys : new Set(Array.isArray(keys) ? keys : []);
  if (wanted.size < 2 || !Array.isArray(orderedKeys) || orderedKeys.length < 2) return { list, moved: 0 };

  const rank = new Map();
  orderedKeys.forEach((key, index) => {
    if (!rank.has(key)) rank.set(key, index);
  });

  const slots = [];
  list.forEach((item, index) => {
    if (wanted.has(keyOf(item))) slots.push(index);
  });
  if (slots.length < 2) return { list, moved: 0 };

  const ordered = slots
    .map((index) => list[index])
    .sort((a, b) => (rank.get(keyOf(a)) ?? 0) - (rank.get(keyOf(b)) ?? 0));

  let moved = 0;
  const next = [...list];
  slots.forEach((slot, index) => {
    if (next[slot] === ordered[index]) return;
    next[slot] = ordered[index];
    moved += 1;
  });
  return moved ? { list: next, moved } : { list, moved: 0 };
}
