// @ts-check
// Tells this browser's other tabs that something they can see changed, so they re-read it.
//
// The queue and the links-box draft both live on the server (see ../../../src/queue/store.js and
// ../../../src/routes/draft.js), which is what makes a reload and a duplicated tab show the same
// thing. But the server has no way to speak *back* to the tabs that didn't make the request: a tick in
// one tab reaches the store and stops there, and every other tab would show a queue that's a step
// behind until it next loaded.
//
// `BroadcastChannel` is the half that makes a change instant. It's scoped to one origin in one
// browser, so it reaches the tabs that share this page's grid right now. Both halves are needed: the
// channel makes a change land immediately, the server makes it survive a reload and reach a tab that
// opens later, or a tab in another browser pointed at the same server.
//
// It carries an announcement rather than the grid itself: two tabs inventing the same merge is how
// the two of them drift apart, so a tab that hears about a change goes and reads the one place that
// defines it.

/** Channel name. Same-origin only, so no other site can post into it. */
export const TAB_CHANNEL = "badge.tabs";

/**
 * The bridge for this tab.
 *
 * @param {{
 *   channel?: string,
 *   broadcast?: (new (name: string) => BroadcastChannel) | undefined,
 *   onQueue?: () => void,
 *   onQueueCleared?: () => void,
 *   onDraft?: () => void,
 *   onFilename?: () => void,
 * }} [options]
 */
export function createTabBridge({ channel = TAB_CHANNEL, broadcast = globalThis.BroadcastChannel, onQueue = () => {}, onQueueCleared = () => {}, onDraft = () => {}, onFilename = () => {} } = {}) {
  /** @type {BroadcastChannel | null} */
  let bus = null;

  /** The one thing both announcements do. */
  function announce(/** @type {string} */ type) {
    try {
      bus?.postMessage({ type });
    } catch {
      // A channel that has stopped (a torn-down context) costs this announcement, nothing more.
    }
  }
  if (broadcast) {
    try {
      bus = new broadcast(channel);
      bus.onmessage = (event) => {
        if (event?.data?.type === "queue") onQueue();
        if (event?.data?.type === "queue-cleared") onQueueCleared();
        if (event?.data?.type === "draft") onDraft();
        if (event?.data?.type === "filename") onFilename();
      };
    } catch {
      // A channel that can't be opened only costs this tab its siblings; it still talks to the
      // server for itself, and will be current the next time it loads.
      bus = null;
    }
  }

  return {
    /** Says "the queue changed, come and look" — to this browser's tabs only. */
    announceQueue() {
      announce("queue");
    },
    /**
     * Says "the queue has been emptied, and the jobs writing into it have been stopped" — to this
     * browser's tabs only.
     *
     * A type of its own rather than a reuse of "queue", because a sibling can't answer it by
     * re-reading. A tab following a profile read adopts nothing while the read is going (that would
     * throw away work in progress), so a plain "come and look" is a message it deliberately ignores —
     * and the answer it asked for a moment ago can still land afterwards and put the cleared clips
     * straight back. A clear is the one queue change a tab has to act on rather than re-read, and
     * this is the only way a tab that didn't press the button hears about it.
     */
    announceQueueCleared() {
      announce("queue-cleared");
    },
    /**
     * Says "the links box changed, come and look" — to this browser's tabs only.
     *
     * A separate message type from a queue change, because the two are adopted by different code and
     * one of them has to be polite about it: a tab will happily replace a queue it isn't editing, but
     * it must not replace text the user is in the middle of typing (see `adoptDraft` in
     * ../app/draft.js).
     */
    announceDraft() {
      announce("draft");
    },
    /**
     * Says "the filename template changed, come and look" — to this browser's tabs only.
     *
     * A third type rather than a reuse of "queue", because the three are adopted by three
     * different pieces of code and a tab that heard "something changed" would have to ask which.
     * Unlike the draft, nothing here has to be polite: the panel holds no half-finished edit, so a
     * sibling always adopts.
     */
    announceFilename() {
      announce("filename");
    },
    close() {
      try {
        bus?.close();
      } catch {}
      bus = null;
    },
  };
}
