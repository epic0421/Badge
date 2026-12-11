// The third state: "we don't yet know whether this page is busy".
//
// A page that loads asks the server two questions — is a save running? is a profile read running? —
// and wants to adopt its stored collection alongside them. The trouble is that both probes claim
// their handle *before* the server has answered: a job's event stream starts arriving immediately and
// its lines need somewhere to be routed, so the handle has to exist first. From that moment every
// "is anything running?" guard on the page says yes — on every ordinary load, where nothing is
// running at all.
//
// Collection adoption was guarded by exactly that check, so it declined on every load and the grid
// came back empty on every refresh. Which was the whole reason the grid is held on the server.
//
// So a probe announces itself here, and anything that needs to ask "busy, or merely undecided?" waits
// for the verdict instead of reading a handle that doesn't mean anything yet.

export function createProbeGate() {
  let pending = 0;
  /** Resolved while nothing is undecided; swapped for a pending promise as soon as something is. */
  let idle = Promise.resolve();
  let wake = null;

  return {
    /** Opens a probe. Must be paired with `close()` once the server has answered. */
    open() {
      pending += 1;
      if (!wake) idle = new Promise((resolve) => (wake = resolve));
    },

    /** Records one probe's verdict. Resolves `settled()` when the last outstanding one lands. */
    close() {
      if (pending > 0) pending -= 1;
      if (pending === 0 && wake) {
        const resolve = wake;
        wake = null;
        resolve();
      }
    },

    /** Resolves once every probe opened so far has answered. Already resolved when none are open. */
    settled: () => idle,

    pending: () => pending,
  };
}
