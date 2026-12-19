// @ts-check
// Releasing a response body we've decided not to read.
//
// `fetch` hands back a live response, and its socket stays out of the pool until the body is
// either read or cancelled. A handler that returns early on a bad status — a 404, a 429, a page
// that named nothing — therefore parks a connection until the server's own timeout expires, and a
// walk that rotates through twenty guests would park twenty sockets.
//
// `cancel()` rejects on a body that has already been consumed, and on one the server sent with no
// body at all (a 204, a HEAD). Both are normal here, and a cleanup failure must never stand in
// front of the error or the empty answer the caller is about to return — so everything is swallowed.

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
    /* the socket goes back to the pool either way */
  }
}
