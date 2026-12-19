// @ts-check
// The worker-pool pattern the POST endpoints need: run many independent fetches at once,
// but not all of them at once.
//
// One primitive rather than a `map`-shaped helper: every caller here streams its answers out
// as they land (so the browser can paint progress) and some stop early when the viewer goes
// away, which a helper that collects a result array can't express. So each caller closes over
// its own cursor and `runPool` only decides how many of those loops exist at once.

/**
 * Runs `worker` in at most `limit` concurrent async loops. The worker closes over whatever
 * shared cursor it pulls work from, so it can stop early (a cancelled request, say).
 *
 * @param {number} taskCount
 * @param {number} limit
 * @param {(index: number) => Promise<void>} worker
 * @returns {Promise<void>}
 */
export async function runPool(taskCount, limit, worker) {
  const workers = Math.min(Math.max(limit, 0), taskCount);
  await Promise.all(Array.from({ length: workers }, worker));
}
