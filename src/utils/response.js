// @ts-check

/**
 * Cancel a response body, ignoring cleanup failures.
 *
 * @param {Response | null | undefined} response
 * @returns {Promise<void>}
 */
export async function drainBody(response) {
  try {
    await response?.body?.cancel();
  } catch {
  }
}
