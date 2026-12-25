// @ts-check

/**
 * Settles `response`'s body, ignoring a cleanup that fails. Safe on a missing response or body.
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
