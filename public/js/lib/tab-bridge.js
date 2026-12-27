// @ts-check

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

  function announce(/** @type {string} */ type) {
    try {
      bus?.postMessage({ type });
    } catch {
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
     * The settings sync refuses to adopt while its own edit or write is pending, so a sibling's read
     * cannot erase that edit; otherwise a sibling always adopts.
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
