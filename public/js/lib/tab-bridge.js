// Tells this browser's other tabs that the grid changed, so they re-read it.
//
// The grid lives on the server, keyed to a cookie that names this browser (see
// ../../../src/collection/store.js), which is what makes a reload, a duplicated tab and a tab on
// another machine all draw the same clips. But the server has no way to speak *back* to the tabs
// that didn't make the request: a tick in one tab reaches the store and stops there, and every other
// tab would show a grid that's a step behind until it next loaded.
//
// `BroadcastChannel` is the half that makes a change instant. It's scoped to one origin in one
// browser, which is exactly the scope the server's collection is keyed to — so a second *browser*
// never hears it, and converges by asking the server instead. Both halves are needed: the channel
// makes a change land immediately, the server makes it survive a restart and reach a tab that opens
// later.
//
// It carries an announcement rather than the grid itself, for the same reason the old doorbell did:
// two tabs inventing the same merge is how the two of them drift apart, so a tab that hears about a
// change goes and reads the one place that defines it.
//
// This used to be a much larger module. It also elected a leader tab to hold the browser's one
// long-lived `GET /status` connection and relay the server's doorbell to its siblings, because
// Firefox caps a page at six connections per origin and every tab holding one spent the whole
// budget. Pages poll now (see ./job-poll.js), so there is no permanent connection to share and no
// role to elect — which is the point: the election was only ever a workaround for holding a socket
// open, and it came with a heartbeat, a watchdog and an election that had to agree with itself about
// who had won.

/** Channel name. Same-origin only, so no other site can post into it. */
export const TAB_CHANNEL = "badge.tabs";

/**
 * The bridge for this tab.
 *
 * @param channel      name of the BroadcastChannel
 * @param broadcast    BroadcastChannel constructor (injectable; absent means "no siblings")
 * @param onCollection called when a sibling says the collection changed
 */
export function createTabBridge({ channel = TAB_CHANNEL, broadcast = globalThis.BroadcastChannel, onCollection = () => {} } = {}) {
  let bus = null;
  if (broadcast) {
    try {
      bus = new broadcast(channel);
      bus.onmessage = (event) => {
        if (event?.data?.type === "collection") onCollection();
      };
    } catch {
      // A channel that can't be opened only costs this tab its siblings; it still talks to the
      // server for itself, and will be current the next time it loads.
      bus = null;
    }
  }

  return {
    /** Says "the grid changed, come and look" — to this browser's tabs only. */
    announceCollection() {
      try {
        bus?.postMessage({ type: "collection" });
      } catch {
        // A channel that has stopped (a torn-down context) costs this announcement, nothing more.
      }
    },
    close() {
      try {
        bus?.close();
      } catch {}
      bus = null;
    },
  };
}
