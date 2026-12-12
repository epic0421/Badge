// The settings drawer: what it takes to open a dialog and hand the page back afterwards.
//
// The drawer's *contents* are the file-name panel's business (see ./filename-panel.js). This file is
// only about the dialog around them — the handful of things a floating panel has to do to behave like
// a dialog rather than like a div that happens to be fixed to the side of the screen:
//
//   - it takes the focus, and gives it back where it came from;
//   - Tab can't walk out of it into a page that's behind a backdrop;
//   - Escape closes it, and clicking the backdrop closes it;
//   - the page underneath can't scroll, so a wheel over the backdrop doesn't move a list the user
//     can't see.
//
// None of that is exotic, but all of it is invisible when it works and each one is a bug report when
// it doesn't. It lives apart from the panel so the panel stays about filenames.

/** What can receive focus, in the order the browser would visit it. */
const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * Wires one dialog.
 *
 * `openers` are the buttons that open it — the masthead's Settings and the queue's "Change this in
 * Settings". Whichever one was pressed is where the focus goes on the way out, because a control that
 * has just been used is the one a keyboard user is standing on.
 *
 * @param {{
 *   drawer: HTMLElement,
 *   backdrop: HTMLElement,
 *   closeButton: HTMLElement,
 *   openers: HTMLElement[],
 *   onOpen?: () => void,
 * }} options
 */
export function createSettingsDrawer({ drawer, backdrop, closeButton, openers = [], onOpen = () => {} }) {
  let lastFocus = null;

  function focusables() {
    return [...drawer.querySelectorAll(FOCUSABLE)].filter((el) => el.offsetParent !== null || el === document.activeElement);
  }

  function open(opener) {
    if (!drawer.hidden) return;
    lastFocus = opener ?? document.activeElement;
    drawer.hidden = false;
    backdrop.hidden = false;
    // The page behind is dimmed and unreachable, so scrolling it would move content the user can't see
    // and can't get back. Restored on the way out.
    document.documentElement.classList.add("drawer-open");
    onOpen();
    // First thing in the drawer, which is the close button: everything else in a dialog you reach
    // with Tab, and the one control you always want first is the way out.
    (focusables()[0] ?? closeButton).focus();
  }

  function close() {
    if (drawer.hidden) return;
    drawer.hidden = true;
    backdrop.hidden = true;
    document.documentElement.classList.remove("drawer-open");
    // Back to the button that opened it, if it's still there and still usable.
    if (lastFocus?.isConnected) lastFocus.focus();
    lastFocus = null;
  }

  for (const opener of openers) {
    opener.onclick = () => open(opener);
  }
  closeButton.onclick = close;
  backdrop.onclick = close;

  // Escape closes, and Tab stays inside. Both are handled on the document rather than the drawer
  // because focus can be on the drawer itself, which is not inside it in the `closest` sense.
  document.addEventListener("keydown", (event) => {
    if (drawer.hidden) return;
    if (event.key === "Escape") {
      event.preventDefault();
      close();
      return;
    }
    if (event.key !== "Tab") return;

    const items = focusables();
    if (!items.length) {
      event.preventDefault();
      return;
    }
    const first = items[0];
    const last = items[items.length - 1];
    const active = document.activeElement;
    // Only redirect the wrap-around; a Tab from anywhere inside the drawer is left to the browser.
    if (event.shiftKey && (active === first || !drawer.contains(active))) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && (active === last || !drawer.contains(active))) {
      event.preventDefault();
      first.focus();
    }
  });

  return { open, close, isOpen: () => !drawer.hidden };
}
