// @ts-check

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
