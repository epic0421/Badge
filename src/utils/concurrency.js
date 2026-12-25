// @ts-check

/**
 * Run workers with at most `limit` concurrent async loops.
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
