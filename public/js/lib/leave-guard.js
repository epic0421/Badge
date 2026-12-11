// @ts-check
// Whether leaving the page is worth a "are you sure?" prompt.
//
// The prompt is deliberately not a blanket "something is happening" warning. It costs a click every
// time, and refreshing while waiting on a long job is a perfectly normal thing to do — so the rule
// has to be quiet in the case where a refresh is genuinely free, and speak up in the others.
//
// What decides it is whether the work outlives the page:
//
//   a save            runs on the server's clock and the next load re-attaches to it (main.js's
//                     `resumeSave`), so a refresh costs nothing — no prompt
//   the collection    is held on the server (see ../../../src/collection/store.js), so a refresh
//                     brings the grid back — no prompt
//   a profile read    survives as a job, but the metadata and size passes running behind it do not —
//                     so it still asks, for their sake rather than its own
//   the metadata pass lives in this page's `fetch()`; it dies with the tab and can't be resumed
//   the link walk     survives as a job too, and pays for its clip pages on the server's clock, so a
//                     refresh costs nothing — which is why it isn't in `fetching` at all
//   the size pass     same as the metadata pass, and it's the wide one — a thousand clips is a
//                     thousand CDN round trips that a reload would pay for all over again
//
// A save outranks everything else. It's the job that runs for minutes, and a size pass can be running
// underneath it; prompting because of the *shorter* of the two would be the opposite of what the
// prompt is for.

/**
 * @param {{ fetching?: boolean, saving?: boolean, sizing?: boolean }} [states]
 * `fetching`: a profile read or the metadata pass is in progress
 * `saving`: a save batch is in flight on the server
 * `sizing`: file sizes are still being probed from the CDN
 * @returns {boolean}
 */
export function needsLeaveWarning({ fetching = false, saving = false, sizing = false } = {}) {
  if (saving) return false;
  return fetching || sizing;
}

/**
 * Installs the `beforeunload` listener.
 *
 * The states are passed as getters rather than values: the page's state changes constantly, and a
 * listener registered once at boot has to read what's true at the moment the user leaves.
 *
 * It lives here rather than inline in main.js because the mechanics are the part that's easy to get
 * wrong and impossible to see: a `beforeunload` listener that merely calls `preventDefault()` does
 * nothing on its own — assigning `returnValue` is what the browser actually looks for, and modern
 * browsers ignore the *value* entirely so a page can't invent its own warning text.
 *
 * @param {{
 *   fetching: () => boolean,
 *   saving: () => boolean,
 *   sizing: () => boolean,
 *   target?: { addEventListener: (type: string, listener: (event: { preventDefault: () => void, returnValue?: string }) => void) => void },
 * }} options
 */
export function installLeaveWarning({ fetching, saving, sizing, target = globalThis }) {
  target.addEventListener("beforeunload", (event) => {
    if (needsLeaveWarning({ fetching: fetching(), saving: saving(), sizing: sizing() })) {
      event.preventDefault();
      event.returnValue = "";
    }
  });
}
