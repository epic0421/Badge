// @ts-check

/**
 * Shared debounce and serialized-write state for browser settings flows.
 *
 * `beginWrite`/`finishWrite` bracket the request lifetime so queued writes also count as pending.
 */
export function createWriteScheduler() {
  /** @type {ReturnType<typeof setTimeout> | null} */
  let timer = null;
  let writeGeneration = 0;
  let inFlight = 0;
  /** @type {Promise<void>} */
  let writeTail = Promise.resolve();

  return {
    get generation() {
      return writeGeneration;
    },
    get pending() {
      return timer !== null || inFlight > 0;
    },
    get inFlight() {
      return inFlight;
    },
    nextGeneration() {
      return ++writeGeneration;
    },
    /** @param {number} generation */
    isCurrent(generation) {
      return generation === writeGeneration;
    },
    /** @param {() => void} callback @param {number} delay */
    schedule(callback, delay) {
      if (timer !== null) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        callback();
      }, delay);
    },
    clearTimer() {
      if (timer !== null) clearTimeout(timer);
      timer = null;
    },
    beginWrite() {
      inFlight += 1;
    },
    finishWrite() {
      inFlight -= 1;
    },
    /** @template T @param {() => Promise<T>} run @returns {Promise<T>} */
    enqueue(run) {
      const result = writeTail.then(run, run);
      writeTail = result.then(() => undefined, () => undefined);
      return result;
    },
  };
}
