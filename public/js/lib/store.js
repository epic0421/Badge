// @ts-check

/**
 * @template {Record<string, unknown>} T
 * @typedef {{
 *   get: (key: keyof T) => T[keyof T],
 *   all: () => T,
 *   set: (patch: Partial<T>) => void,
 *   subscribe: (listener: (s: T) => void) => () => boolean,
 * }} Store
 */

/**
 * Create a small observable store.
 *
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
    /** Return the whole snapshot. */
    all: () => current,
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
    /** @param {(s: T) => void} listener @returns {() => boolean} */
    subscribe(listener) {
      listener(current);
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
