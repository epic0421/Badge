// @ts-check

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
