// @ts-check

/**
 * Insert items after an anchor key, or at the requested end.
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
 * Reorder selected cards within their existing slots.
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

  /** @type {number[]} */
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
