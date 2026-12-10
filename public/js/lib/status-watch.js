// Listens for the server's doorbell, so a save started in one tab reaches the tabs already open.
//
// Every page holds one `GET /status` open (see ../../../src/jobs/status.js for the server half) and
// is told which save to look at the moment one opens or closes. That replaces two things this page
// used to do: a `localStorage` write that doubled as an announcement, and the `storage` event that
// listened for it. Both were a way of telling a *sibling document* something the server knew and
// couldn't say — which is a strange thing to build out of web storage once you notice it.
//
// What the bell carries is an id, not the batch. The page goes and asks `GET /download`, so the
// snapshot, the live events and the closing summary all still come from the one place that defines
// them. This module never learns what the save contains.
//
// `EventSource` is here rather than a hand-rolled fetch loop for one reason: it reconnects by
// itself. This is the channel that tells a page about work it would otherwise never notice, so a
// connection dropped by a proxy restart has to come back without the page doing anything.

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
 * Returns a function that stops watching.
 */
export function watchServerStatus({
  url = "/status",
  isIdle = () => true,
  onLook,
  eventSource: EventSourceImpl = globalThis.EventSource,
  retryIntervalMs = RETRY_INTERVAL_MS,
  maxRetries = MAX_RETRIES,
} = {}) {
  if (!EventSourceImpl) return () => {};

  let source = null;
  let stopped = false;
  let timer = null;
  let retries = 0;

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

  function connect() {
    source = new EventSourceImpl(url);
    source.onmessage = (event) => {
      let state;
      try {
        state = JSON.parse(event.data);
      } catch {
        return;
      }
      // `running: false` means there's nothing to go and look at, and a retry still waiting on a
      // batch that has since finished should stop rather than keep probing for nothing.
      if (!state?.running) return stopRetrying();
      look();
    };
    // EventSource reconnects on its own, so there's nothing to do here but wait for it to.
    source.onerror = () => {};
  }

  connect();

  return () => {
    stopped = true;
    stopRetrying();
    source?.close();
  };
}
