// @ts-check
// A tiny observable for the handful of page-wide flags several modules read and one writes.
//
// The page has a few booleans that everything else keys off: is a fetch running, is a save running,
// is the size pump still draining. A flag that two modules read and one writes doesn't need to be
// passed around — it needs to live in one place and be watched.
//
// So: a flow *sets* the flag it owns when its own state changes; the page *subscribes* and repaints
// the controls. One writer per flag, one subscriber, no cycle. It's deliberately not a general state
// library — no paths, no middleware, no batching — because the whole need is "these few booleans
// changed, re-sync the buttons", and anything more would be a framework in disguise.
//
// `set` only notifies when a value actually changed, so a flow can call it liberally at the end of a
// step without spamming repaints.

/**
 * What `createStore` hands back, named so a flow can say which flags it reads and writes without
 * importing the store instance: `Store<{ fetching: boolean }>` is a store that only answers for
 * `fetching`, which is what a caller that touches one flag should be held to.
 *
 * @template {Record<string, unknown>} T
 * @typedef {{
 *   get: (key: keyof T) => T[keyof T],
 *   all: () => T,
 *   set: (patch: Partial<T>) => void,
 *   subscribe: (listener: (s: T) => void) => () => boolean,
 * }} Store
 */

/**
 * @template {Record<string, unknown>} T
 * @param {T} initial
 * @returns {Store<T>}
 */
export function createStore(initial) {
  /** @type {T} */
  let current = { ...initial };
  /** @type {Set<(s: T) => void>} */
  const listeners = new Set();

  return {
    /** @param {keyof T} key */
    get: (key) => current[key],
    /** The whole snapshot, for a subscriber that reads several flags at once. */
    all: () => current,
    /** Shallow-merges `patch` and notifies, but only if something actually changed. */
    /** @param {Partial<T>} patch */
    set(patch) {
      let changed = false;
      for (const [key, value] of Object.entries(patch)) {
        if (current[key] !== value) {
          // The cast is the generic's fault, not the code's: `key` came out of `patch`, so it is one
          // of T's own keys and `value` is that key's type — but `Object.entries` widens both to
          // `string` and `unknown`, and TypeScript won't index-write a generic either way.
          current[/** @type {keyof T} */ (key)] = value;
          changed = true;
        }
      }
      if (changed) for (const listener of listeners) listener(current);
    },
    /** Runs `listener` now and on every change; returns an unsubscribe. */
    /** @param {(s: T) => void} listener @returns {() => boolean} */
    subscribe(listener) {
      listener(current);
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
