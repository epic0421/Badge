// A tiny observable for the handful of page-wide flags several modules read and one writes.
//
// The page has a few booleans that everything else keys off: is a fetch running, is a save running,
// is a link pass holding the collection frozen, is the size pump still draining. Before this, each
// was reached through a callback handed from module to module (the flows were handed `syncClearButton`
// and `saveOwnsGrid` and `isFetching` and so on, ~20 call sites and a pair of lazy arrows to break the
// cycle between the two flows). A flag that two modules read and one writes doesn't need to be passed
// around — it needs to live in one place and be watched.
//
// So: a flow *sets* the flag it owns when its own state changes; the page *subscribes* and repaints
// the controls. One writer per flag, one subscriber, no cycle. It's deliberately not a general state
// library — no paths, no middleware, no batching — because the whole need is "these few booleans
// changed, re-sync the buttons", and anything more would be a framework in disguise.
//
// `set` only notifies when a value actually changed, so a flow can call it liberally at the end of a
// step without spamming repaints.

/**
 * @template {Record<string, unknown>} T
 * @param {T} initial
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
    set(patch) {
      let changed = false;
      for (const [key, value] of Object.entries(patch)) {
        if (current[key] !== value) {
          current[key] = value;
          changed = true;
        }
      }
      if (changed) for (const listener of listeners) listener(current);
    },
    /** Runs `listener` now and on every change; returns an unsubscribe. */
    subscribe(listener) {
      listener(current);
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
