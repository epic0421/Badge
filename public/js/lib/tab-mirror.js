// How a save started in one tab reaches the tabs that were already open.
//
// A batch runs on the server's clock and the server fans its events out to every attached viewer,
// so any number of tabs can watch one download. The gap was timing: a page only asks "is anything
// running?" once, at load. A tab that was already open when another tab pressed Download therefore
// sat there showing an idle page beside a download it had no idea about — and its own Download
// button answered "a download is already running", which is a strange thing to say to someone who
// can see nothing happening.
//
// The snapshot a saving tab writes to shared storage is the signal. `storage` events fire in every
// *other* same-origin document when localStorage changes and never in the one that wrote it, which
// is precisely the set of tabs that need waking — the writer already knows.
//
// Only an idle tab adopts. A page mid-fetch or mid-save already owns the progress bar and the page
// lock, and bolting a second batch onto it would have the two fight over both.

/**
 * Wakes idle tabs when shared storage says a job may have started.
 *
 * `target` is the object the listener goes on — the window, because that's what receives `storage`
 * events — `key` the storage key whose changes mean something, `isIdle` whether this page is free to
 * take on a job it didn't start, and `onHandoff` the act of looking for one and following it.
 *
 * Returns the unsubscribe, mostly so a test can prove the listener is attached once.
 */
export function installJobHandoff({ target, key, isIdle, onHandoff }) {
  // One handoff at a time. Without this, two writes landing while the first probe is still in
  // flight would attach twice to the same batch: two streams, two progress bars, two closing
  // messages. It stays set for the whole batch, which is harmless — an attached page isn't idle
  // either, so the two guards cover the same window from different sides.
  let pending = false;

  const handler = (event) => {
    // `key` is null when the whole store is cleared, which says nothing about a job starting.
    if (event.key !== key || pending || !isIdle()) return;
    pending = true;
    // Deferred a microtask so a page isn't re-entered from inside the event that woke it, and
    // swallowed either way: a failed look-for-a-job must not wedge the page or log a rejection for
    // a question that's normally answered "nothing running". The next write gets another try.
    Promise.resolve()
      .then(onHandoff)
      .catch(() => {})
      .finally(() => (pending = false));
  };

  target.addEventListener("storage", handler);
  return () => target.removeEventListener("storage", handler);
}
