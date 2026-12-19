// @ts-check
// The settings drawer: what it takes to open a dialog and hand the page back afterwards. The drawer's
// *contents* are the file-name panel's business (see ./filename-panel.js); this file is the dialog
// around them, kept apart so the panel stays about filenames. A floating panel has to:
//
//   - take the focus, and give it back where it came from;
//   - keep Tab from walking out into a page that's behind a backdrop;
//   - close on Escape and on a backdrop click;
//   - stop the page underneath scrolling, so a wheel over the backdrop doesn't move a list the user
//     can't see.

/** What can receive focus, in the order the browser would visit it. */
const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * The four controls the dialog owns, plus the buttons that open it. Named so a caller can hand the
 * whole thing over in one cast rather than four — `./queue-layout.test.js` pins the `openers` array in
 * ./main.js as a literal, so the ids inside it can't each carry their own element type.
 *
 * @typedef {{
 *   drawer: HTMLElement,
 *   backdrop: HTMLElement,
 *   closeButton: HTMLElement,
 *   openers: HTMLElement[],
 *   onOpen?: () => void,
 * }} DrawerOptions
 */

/**
 * Wires one dialog.
 *
 * `openers` are the buttons that open it — the masthead's Settings and the queue's "Change this in
 * Settings". Whichever one was pressed is where the focus goes on the way out, because a control that
 * has just been used is the one a keyboard user is standing on.
 *
 * @param {DrawerOptions} options
 */
export function createSettingsDrawer({ drawer, backdrop, closeButton, openers = [], onOpen = () => {} }) {
  /** The control to hand focus back to on the way out, if it's still in the document. */
  /** @type {HTMLElement | null} */
  let lastFocus = null;

  /** @returns {HTMLElement[]} */
  function focusables() {
    // `offsetParent` is the visibility test: it's null for anything `display: none`, which is how a
    // disabled-but-hidden control is kept out of the tab ring. It's on HTMLElement, not Element, and
    // every selector in FOCUSABLE matches an HTML element — but `querySelectorAll` only infers that
    // from a literal selector, not a constant, so the element type is stated at the filter instead.
    const items = /** @type {NodeListOf<HTMLElement>} */ (drawer.querySelectorAll(FOCUSABLE));
    return [...items].filter((el) => el.offsetParent !== null || el === document.activeElement);
  }

  /** @param {HTMLElement | null} [opener] */
  function open(opener) {
    if (!drawer.hidden) return;
    // The DOM lib types `activeElement` as `Element | null`, but focus only ever lands on something
    // that can take it — which is what `lastFocus` is declared as, and all it is used for is `focus()`.
    // @ts-expect-error -- `Element` is not assignable to `HTMLElement`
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
