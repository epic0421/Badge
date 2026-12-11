// Listens for the server's doorbell, so a save started in one tab reaches the tabs already open.
//
// A page can find out about a save on its own — `GET /download` answers "what's running?" — but only
// at a moment it chooses. That's fine for a page that's loading, and useless for one that's already
// open and idle: nothing about its own state changes when another tab starts a batch, so it has no
// moment to choose. It would have to ask again on a timer, which is either laggy or chatty.
//
// So the server pushes instead (see ../../../src/jobs/status.js for the server half), and this is the
// listener. What the bell carries is one boolean, not the batch: the page then goes and asks
// `GET /download`, so the snapshot, the live events and the closing summary all still come from the
// one place that defines them. This module never learns what the save contains.
//
// The connection itself is not this module's business — it arrives as a `transport`, because whether
// *this* page should hold a socket at all is a question about the other tabs in the browser
// (./tab-bridge.js). A leader tab's transport wraps a real `EventSource`; a follower's delivers the
// leader's relays and opens nothing. The rules below are the same either way, which is the point: a
// page's behaviour must not depend on which side of the browser a bell arrived from.
//
// `EventSource` is used for the real connection rather than a hand-rolled fetch loop for one reason:
// it reconnects by itself. This is the channel that tells a page about work it would otherwise never
// notice, so a connection dropped by a proxy restart has to come back without the page doing
// anything.

// How long to keep trying after a bell that arrived while this page was busy. The page can't look
// while it owns the progress bar, and the bell won't ring again for this batch — so without a
// retry, a tab that was mid-fetch when a save started misses it until the save *ends*, which is
// the exact hole this module exists to close. Bounded, because a bell that's already stale (the
// batch came and went) must not keep a page probing forever.
const RETRY_INTERVAL_MS = 2_000;
const MAX_RETRIES = 30; // ~60s: longer than any fetch this page would plausibly be finishing

/**
 * Starts watching, and calls `onLook()` when there's a save this page should attach to.
 *
 * `isIdle` is asked at the moment of the bell, not at construction: whether the page may go looking
 * is a question about what it's doing right then. A page mid-save or mid-fetch owns the progress bar
 * and the page lock, and attaching a second batch would have them fight over both.
 *
 * `transport` is `{ connect(onFrame), onLeadership?(fn) }`. `connect` is called again whenever
 * leadership moves, because a tab that just became the leader has to open the real connection and one
 * that just lost it has to stop holding one.
 *
 * Returns a function that stops watching.
 */
export function watchServerStatus({
  transport,
  isIdle = () => true,
  onLook,
  retryIntervalMs = RETRY_INTERVAL_MS,
  maxRetries = MAX_RETRIES,
} = {}) {
  let stopped = false;
  let timer = null;
  let retries = 0;
  let connection = null;

  const stopRetrying = () => {
    if (!timer) return;
    clearInterval(timer);
    timer = null;
    retries = 0;
  };

  /**
   * Looks now if this page is free, otherwise arranges to look as soon as it is.
   *
   * `onLook` is expected to settle quickly and to be safe to call twice — it's the same probe the
   * page runs at boot, which answers "nothing is running" without side effects.
   */
  function look() {
    if (stopped) return;
    if (!isIdle()) {
      // Busy, so this bell can't be answered yet. Keep the question alive rather than dropping it.
      if (timer) return;
      timer = setInterval(() => {
        if (++retries > maxRetries) return stopRetrying();
        if (!isIdle()) return;
        stopRetrying();
        look();
      }, retryIntervalMs);
      return;
    }

    stopRetrying();
    // A probe that throws (server down mid-request) must not kill the listener: the next bell, or
    // the retry below, is how the page finds out about the batch that's still running.
    Promise.resolve()
      .then(onLook)
      .catch(() => {});
  }

  /** One frame of the bell, from whichever side of the browser delivered it. */
  function onFrame(payload) {
    // `running: false` means there's nothing to go and look at, and a retry still waiting on a batch
    // that has since finished should stop rather than keep probing for nothing.
    if (!payload?.running) return stopRetrying();
    look();
  }

  /** (Re)opens the connection for whichever role this tab holds right now. */
  function reconnect() {
    if (stopped) return;
    connection?.close();
    connection = transport.connect(onFrame);
  }

  reconnect();
  // Leadership is the one thing that can change underneath a live watch. EventSource handles a dead
  // socket on its own; nothing else tells a follower that it just inherited the connection.
  transport.onLeadership?.(reconnect);

  return () => {
    stopped = true;
    stopRetrying();
    connection?.close();
  };
}
