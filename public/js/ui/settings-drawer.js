// @ts-check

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
    const items = /** @type {NodeListOf<HTMLElement>} */ (drawer.querySelectorAll(FOCUSABLE));
    return [...items].filter((el) => el.offsetParent !== null || el === document.activeElement);
  }

  /** @param {HTMLElement | null} [opener] */
  function open(opener) {
    if (!drawer.hidden) return;
    // @ts-expect-error -- `Element` is not assignable to `HTMLElement`
    lastFocus = opener ?? document.activeElement;
    drawer.hidden = false;
    backdrop.hidden = false;
    document.documentElement.classList.add("drawer-open");
    onOpen();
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
