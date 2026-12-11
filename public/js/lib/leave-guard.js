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
//                     brings the grid back — no prompt. It used to prompt, because the grid really
//                     did die with the tab; that's no longer true, and prompting for it now would be
//                     a click for a loss that doesn't happen
//   a profile read    survives as a job, but the size and link passes running behind it do not — so
//                     it still asks, for their sake rather than its own
//   the metadata pass lives in this page's `fetch()`; it dies with the tab and can't be resumed
//   the link pass     same, and it's the slow one (a disguised clip costs a whole clip page each)
//   the size pass     same, and it's the wide one — a thousand clips is a thousand CDN round trips
//                     that a reload would pay for all over again
//
// A save outranks everything else. It's the job that runs for minutes, and a link or size pass can be
// running underneath it; prompting because of the *shorter* of the two would be the opposite of what
// the prompt is for.

/**
 * @param fetching a profile read, the metadata pass, or the link pass is in progress
 * @param saving   a save batch is in flight on the server
 * @param sizing   file sizes are still being probed from the CDN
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
 */
export function installLeaveWarning({ fetching, saving, sizing, target = globalThis }) {
  target.addEventListener("beforeunload", (event) => {
    if (needsLeaveWarning({ fetching: fetching(), saving: saving(), sizing: sizing() })) {
      event.preventDefault();
      event.returnValue = "";
    }
  });
}
