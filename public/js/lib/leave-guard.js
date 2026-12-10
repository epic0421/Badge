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
//   a profile read    also survives, and its snapshot hands back the clips read so far; but the
//                     size and link passes running behind it do not survive, and neither does a
//                     collection the user was looking at — so it still asks
//   the metadata pass lives in this page's `fetch()`; it dies with the tab and can't be resumed
//   the link pass     same, and it's the slow one (a disguised clip costs a whole clip page each)
//   the collection    comes back from the batch itself while a save is in flight, which is the one
//                     case the rule already waves through; outside a save a refresh really does
//                     empty the grid
//
// A save outranks everything else. It's the job that runs for minutes, and a link pass can be
// running underneath it; prompting because of the *shorter* of the two would be the opposite of
// what the prompt is for.

/**
 * @param fetching      a profile read, the metadata pass, or the link pass is in progress
 * @param saving        a save batch is in flight on the server
 * @param hasCollection the grid holds clips that a refresh would throw away
 */
export function needsLeaveWarning({ fetching = false, saving = false, hasCollection = false } = {}) {
  if (saving) return false;
  return fetching || hasCollection;
}

/**
 * Installs the `beforeunload` listener.
 *
 * The three states are passed as getters rather than values: the page's state changes constantly,
 * and a listener registered once at boot has to read what's true at the moment the user leaves.
 *
 * It lives here rather than inline in main.js because the mechanics are the part that's easy to get
 * wrong and impossible to see: a `beforeunload` listener that merely calls `preventDefault()` does
 * nothing on its own — assigning `returnValue` is what the browser actually looks for, and modern
 * browsers ignore the *value* entirely so a page can't invent its own warning text.
 */
export function installLeaveWarning({ fetching, saving, hasCollection, target = globalThis }) {
  target.addEventListener("beforeunload", (event) => {
    if (needsLeaveWarning({ fetching: fetching(), saving: saving(), hasCollection: hasCollection() })) {
      event.preventDefault();
      event.returnValue = "";
    }
  });
}
