import { test } from "node:test";
import assert from "node:assert/strict";

import { createSettingsDrawer } from "../../public/js/ui/settings-drawer.js";

// The drawer is the one part of the new page that can be driven for real rather than read as source.
//
// It's a dialog, and a dialog's job is a handful of behaviours that are invisible when they work and
// each one is a bug report when it doesn't: focus goes in, focus comes back out, Escape closes, Tab
// can't walk into the page behind the backdrop, and the page underneath can't scroll. Those are
// behaviours, not markup, so they're tested by doing them.
//
// `settings-drawer.js` touches only the small part of the DOM listed in `makeDom` below — no
// rendering, no layout — so a shim is enough to exercise it. The shim is deliberately not a browser:
// it has no layout, so `offsetParent` is a field the test sets rather than something computed.

/** A focusable element, as the drawer sees it. */
function control(name) {
  return {
    name,
    isConnected: true,
    offsetParent: {},
    focused: 0,
    focus() {
      this.focused += 1;
      // The drawer reads `document.activeElement` to decide whether a Tab has to be redirected, so
      // the shim has to keep it honest or every Tab looks like it came from outside the dialog.
      if (globalThis.document) globalThis.document.activeElement = this;
    },
  };
}

/**
 * Installs the document the drawer expects, and returns the pieces the test needs.
 *
 * `names` are the controls inside the drawer, in the order the browser would Tab through them. The
 * close button is always the first, because that's what the markup is written with.
 */
function makeDom(names = []) {
  const listeners = [];
  const contents = [control("close"), ...names.map(control)];
  const [closeButton, ...inside] = contents;
  const opener = control("settings");
  const drawer = {
    hidden: true,
    contains: (el) => contents.includes(el),
    querySelectorAll: () => contents,
  };
  const backdrop = { hidden: true, onclick: null };
  const html = { classes: new Set(), classList: { add: (c) => html.classes.add(c), remove: (c) => html.classes.delete(c) } };

  globalThis.document = {
    activeElement: null,
    documentElement: html,
    addEventListener: (type, handler) => listeners.push({ type, handler }),
  };

  const drawerHandle = createSettingsDrawer({ drawer, backdrop, closeButton, openers: [opener] });
  const press = (key, { shiftKey = false } = {}) => {
    for (const { type, handler } of listeners) if (type === "keydown") handler({ key, shiftKey, preventDefault() {} });
  };
  return { drawer: drawerHandle, drawerEl: drawer, backdrop, closeButton, inside, opener, press, html };
}

test("opening takes the focus, locks the page, and shows the backdrop", () => {
  const { drawer, drawerEl, backdrop, closeButton, opener, html } = makeDom(["checkbox"]);
  assert.equal(drawer.isOpen(), false, "the markup starts closed, and the module agrees");

  opener.onclick();
  assert.equal(drawer.isOpen(), true);
  assert.equal(drawerEl.hidden, false);
  assert.equal(backdrop.hidden, false, "the backdrop is what makes the bar behind it unreachable");
  assert.equal(html.classes.has("drawer-open"), true, "the page underneath can't scroll");
  assert.equal(closeButton.focused, 1, "the way out is the first thing you can reach");
  assert.equal(opener.focused, 0, "and the opener is not where the focus goes");
});

test("Escape closes, and the focus goes back to the button that opened it", () => {
  const { drawer, drawerEl, backdrop, closeButton, inside, opener, press, html } = makeDom(["checkbox"]);
  opener.onclick();
  const checkbox = inside[0];
  checkbox.focus();

  press("Escape");
  assert.equal(drawer.isOpen(), false);
  assert.equal(drawerEl.hidden, true);
  assert.equal(backdrop.hidden, true);
  assert.equal(html.classes.has("drawer-open"), false);
  assert.equal(opener.focused, 1, "a control that's just been used is where a keyboard user is standing");
  assert.equal(checkbox.focused, 1, "and the focus had genuinely left it");
});

test("the close button and the backdrop both close it", () => {
  const { drawer, closeButton, backdrop, opener } = makeDom();
  opener.onclick();
  closeButton.onclick();
  assert.equal(drawer.isOpen(), false);

  opener.onclick();
  backdrop.onclick();
  assert.equal(drawer.isOpen(), false);
});

test("Tab wraps at both ends instead of walking into the page behind", () => {
  const { drawer, closeButton, inside, press, opener } = makeDom(["checkbox", "reset"]);
  const first = closeButton;
  const middle = inside[0];
  const last = inside[1];
  opener.onclick();
  // Opening already put the focus on the first control, so everything below is counted in moves
  // rather than totals.
  const moves = () => ({ first: first.focused, middle: middle.focused, last: last.focused });

  // From the last control forward, the browser would leave the dialog; the module puts you back on
  // the first instead.
  last.focus();
  const beforeForward = moves();
  press("Tab");
  assert.equal(first.focused, beforeForward.first + 1);
  assert.equal(last.focused, beforeForward.last, "and it didn't also stay on the last");

  // …and backwards from the first lands on the last.
  first.focus();
  const beforeBack = moves();
  press("Tab", { shiftKey: true });
  assert.equal(last.focused, beforeBack.last + 1);

  // A Tab from the middle of the dialog is left to the browser — hijacking it would break the order
  // the markup was written in.
  middle.focus();
  const beforeMiddle = moves();
  press("Tab");
  assert.deepEqual(moves(), beforeMiddle);
});

test("a control that's gone away doesn't steal the focus back", () => {
  // The opener is a button in the page. If a re-render replaced it while the drawer was open,
  // `focus()` on the detached node would do nothing at all and the user would be left on the body.
  const { drawer, closeButton, opener, press } = makeDom();
  opener.onclick();
  opener.isConnected = false;
  press("Escape");
  assert.equal(drawer.isOpen(), false, "it still closes");
  assert.equal(opener.focused, 0, "and it doesn't try to focus a node that isn't in the document");
});

test("a drawer that's closed ignores the keys", () => {
  const { drawer, closeButton, press, html } = makeDom();
  press("Escape");
  press("Tab");
  assert.equal(drawer.isOpen(), false);
  assert.equal(html.classes.size, 0, "nothing was added to the document while it was closed");
});

test("either opener opens it, and the one that did gets the focus back", () => {
  // The masthead's Settings button and the queue's "Change this in Settings" open the same dialog.
  // Whichever was pressed is where a keyboard user is standing when it closes.
  const { drawer, closeButton, opener, press } = makeDom();
  const second = control("template-edit");
  second.onclick = () => drawer.open(second);

  second.onclick();
  press("Escape");
  assert.equal(drawer.isOpen(), false);
  assert.equal(second.focused, 1, "the button that actually opened it");
  assert.equal(opener.focused, 0);

  opener.onclick();
  press("Escape");
  assert.equal(opener.focused, 1);
  assert.equal(closeButton.focused, 2, "the close button was where the focus went on the way in, both times");
});
