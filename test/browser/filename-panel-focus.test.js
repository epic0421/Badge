import { test } from "node:test";
import assert from "node:assert/strict";

// The drawer's file-name section, driven rather than read as text.
//
// `ui/filename-panel.js` is the drawer module whose whole job is focus. It rebuilds its rows on every
// change, and a rebuild throws away the element the user is standing on — so "which element holds
// focus after a toggle" is this module's actual behaviour, not an incidental one, and it's the kind a
// regex over the source can't see at all.
//
// The module is importable because it reaches `shared/` by relative path rather than through the
// `@shared/` import map, which Node doesn't implement. What it can't have is a real browser, so the
// shim below models the one DOM rule the behaviour turns on: `focus()` on a detached element does
// nothing, and focus stays where it was. That rule *is* the bug.

const PART_IDS = ["game", "username", "title", "date", "time"];
const ALL_ON = { order: PART_IDS, enabled: [...PART_IDS], dateFormat: "iso" };

/**
 * A DOM small enough to hold the panel and honest about connection.
 *
 * `replaceChildren` detaches what it replaces and `focus` refuses a detached node, both as the browser
 * does. A shim that let a detached node take focus would pass the test the real bug fails.
 */
function makeDom() {
  let uid = 0;

  class El {
    constructor(tag) {
      this.tagName = tag.toUpperCase();
      this.uid = ++uid;
      this.children = [];
      this.parentNode = null;
      this.isConnected = false;
      this.id = "";
      this.textContent = "";
      this.value = "";
      this.checked = false;
      this.disabled = false;
      this.dataset = {};
      this.attrs = {};
      // `className` below is an accessor over this set: the panel assigns class names as strings
      // (`button.className = "btn-plain part-move"`), and the selectors have to match on them.
      this.classes = new Set();
      this.classList = {
        add: (c) => this.classes.add(c),
        remove: (c) => this.classes.delete(c),
        toggle: (c, on) => (on ? this.classes.add(c) : this.classes.delete(c)),
        contains: (c) => this.classes.has(c),
      };
      this.onclick = null;
      this.onchange = null;
    }

    get className() {
      return [...this.classes].join(" ");
    }

    set className(value) {
      this.classes = new Set(String(value).split(/\s+/).filter(Boolean));
    }

    setAttribute(name, value) {
      this.attrs[name] = String(value);
    }

    getAttribute(name) {
      return name in this.attrs ? this.attrs[name] : null;
    }

    append(...nodes) {
      for (const node of nodes) {
        node.parentNode = this;
        node.connect();
        this.children.push(node);
      }
      return this;
    }

    /** Detaches the previous children and connects the new ones, as the browser does. */
    replaceChildren(...nodes) {
      for (const old of this.children) old.disconnect();
      this.children = [];
      return this.append(...nodes);
    }

    connect() {
      this.isConnected = true;
      for (const child of this.children) child.connect();
    }

    disconnect() {
      this.isConnected = false;
      for (const child of this.children) child.disconnect();
    }

    focus() {
      // The rules the whole test turns on: a detached element cannot be focused, and neither can a
      // disabled one. In both cases the browser makes `focus()` a no-op and leaves focus where it
      // was — which is how a rebuild that lands the user on a now-disabled button loses the keyboard.
      if (!this.isConnected || this.disabled) return;
      document.activeElement = this;
    }

    /** Depth-first over this subtree's connected descendants. */
    find(predicate) {
      for (const child of this.children) {
        if (predicate(child)) return child;
        const deeper = child.find(predicate);
        if (deeper) return deeper;
      }
      return null;
    }

    /** The selectors the panel uses, and nothing else. */
    querySelector(selector) {
      // `.part-move` is honoured as a class, not ignored: the row carries `data-part` too, so a
      // predicate that only looked at the attribute would match the row before its button.
      const isMove = (el) => el.classes.has("part-move");
      const move = /^\.part-move\[data-part="([^"]+)"\]\[data-direction="([^"]+)"\]$/.exec(selector);
      if (move) return this.find((el) => isMove(el) && el.dataset.part === move[1] && el.dataset.direction === move[2]);
      const liveMove = /^\.part-move\[data-part="([^"]+)"\]:not\(\[disabled\]\)$/.exec(selector);
      if (liveMove) return this.find((el) => isMove(el) && el.dataset.part === liveMove[1] && !el.disabled);
      const id = /^#([\w-]+)$/.exec(selector);
      if (id) return this.find((el) => el.id === id[1]);
      throw new Error(`shim does not implement selector: ${selector}`);
    }
  }

  const body = new El("body");
  body.isConnected = true;

  const document = {
    activeElement: body,
    body,
    createElement: (tag) => new El(tag),
    createElementNS: (_ns, tag) => new El(tag),
    querySelector: () => null,
    // Walks the connected tree, so an element the panel has just thrown away is not findable — which
    // is exactly the situation the panel's own refocus has to survive.
    getElementById: (id) => body.find((el) => el.id === id),
  };

  const mount = (id, tag) => {
    const el = new El(tag);
    el.id = id;
    body.append(el);
    return el;
  };

  return {
    document,
    body,
    list: mount("filename-list", "div"),
    preview: mount("filename-preview", "p"),
    resetButton: mount("filename-reset", "button"),
    formatSelect: mount("filename-date-format", "select"),
  };
}

/** Enough of `createFilenameSettingsSync`'s surface to drive the panel: it only ever calls these four. */
function fakeSync(initial) {
  const clone = (s) => ({ ...s, order: [...s.order], enabled: [...s.enabled] });
  let current = clone(initial);
  const sync = {
    changes: [],
    get: () => clone(current),
    isLoaded: () => true,
    change: (next) => {
      sync.changes.push(clone(next));
      current = clone(next);
      sync.onChanged?.();
    },
    set: (next) => sync.change(next),
  };
  return sync;
}

/**
 * Installs the DOM, imports the panel, and wires it to a fake sync.
 *
 * The panel grabs its five elements while its module body runs, so the shim has to exist before the
 * `import()` — which is why this can't be a top-level import. Each test gets a fresh module instance
 * from a cache-busting query so the two don't share a `settings` closure.
 */
let imports = 0;
async function loadPanel(settings) {
  const dom = makeDom();
  globalThis.document = dom.document;
  const panel = await import(`../../public/js/ui/filename-panel.js?test=${++imports}`);
  const sync = fakeSync(settings);
  sync.onChanged = () => panel.initFilenamePanel(sync);
  panel.initFilenamePanel(sync);
  return { ...dom, sync };
}

const checkboxFor = (dom, part) => dom.document.getElementById(`filename-part-${part}`);

test("ticking a file-name part keeps focus on that checkbox", async () => {
  const dom = await loadPanel(ALL_ON);
  const box = checkboxFor(dom, "title");
  assert.ok(box, "every part's checkbox has an id, which is how the panel finds it again");

  // Where the browser would put it after Space: on the box itself.
  box.focus();
  assert.equal(document.activeElement, box, "the shim starts with focus on the box");

  box.checked = false;
  box.onchange();

  assert.equal(dom.sync.changes.length, 1, "the toggle reached the settings sync");
  const focused = document.activeElement;
  assert.equal(focused.id, "filename-part-title", "focus is back on the title checkbox, not on the body");
  assert.equal(focused.isConnected, true, "and on the checkbox that is actually in the page now");
  assert.notEqual(focused, box, "which is a rebuilt element, not the one that was thrown away");
});

test("unticking a part keeps focus, and the last part left on is refused without a rebuild", async () => {
  const dom = await loadPanel({ ...ALL_ON, enabled: ["title"] });
  const box = checkboxFor(dom, "title");

  box.focus();
  box.checked = false;
  box.onchange();

  assert.equal(dom.sync.changes.length, 0, "a name with no parts in it is never sent to the server");
  assert.equal(box.checked, true, "the box goes back where it was");
  assert.equal(document.activeElement, box, "and nothing was rebuilt, so focus never moved");
});

test("the move buttons keep focus on the button that was pressed", async () => {
  const dom = await loadPanel(ALL_ON);
  const button = dom.list.querySelector('.part-move[data-part="title"][data-direction="up"]');
  assert.ok(button, "a middle part has a working move-up button");

  button.focus();
  button.onclick();

  assert.equal(dom.sync.changes.length, 1, "the move reached the settings sync");
  const focused = document.activeElement;
  assert.equal(focused.dataset.part, "title", "focus stayed on title's move-up button");
  assert.equal(focused.dataset.direction, "up", "rather than falling to the body");
  assert.equal(focused.isConnected, true, "on the rebuilt button");
});

test("moving a part to the top keeps the keyboard, though its move-up button is now disabled", async () => {
  // A part sitting at the top has no "up" left to press, so the rebuild disables the very button the
  // user just pressed — and `focus()` on a disabled control is a no-op that leaves focus on the body.
  // From there the drawer's focus trap throws the next Tab out of the list altogether, which is the
  // exact loss the panel's re-find exists to prevent.
  const dom = await loadPanel(ALL_ON);
  const button = dom.list.querySelector('.part-move[data-part="username"][data-direction="up"]');
  assert.ok(button, "the second part has a working move-up button");

  button.focus();
  button.onclick();

  assert.equal(dom.sync.changes.length, 1, "the move reached the settings sync");
  assert.deepEqual(dom.sync.changes[0].order.slice(0, 2), ["username", "game"], "and username is now at the top");

  const focused = document.activeElement;
  assert.notEqual(focused, dom.body, "focus did not fall to the body");
  assert.equal(focused.dataset.part, "username", "it stayed on username's row");
  assert.equal(focused.dataset.direction, "down", "on the arrow that is still usable at the top");
  assert.equal(focused.disabled, false, "and that a browser will actually take focus on");
});
