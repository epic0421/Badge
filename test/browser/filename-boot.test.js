import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

import { PUBLIC_DIR } from "../../src/config.js";
import { NONCE_MARKER } from "../../src/http/static.js";
import { PARTS, DATE_FORMATS, DEFAULT_ORDER, DEFAULT_DATE_FORMAT } from "../../public/js/lib/filename.js";

// index.html carries the filename panel's tiles and date-format options as static markup, so the
// panel is the right height on the very first paint. Two things follow, and both are tested here:
//
//   1. The markup has to match lib/filename.js's defaults. If a part or a format is added there and
//      not here, the panel is short by a tile until the module loads and the page jumps.
//   2. The inline script that applies the *saved* settings has to accept and reject saved state the
//      same way lib/filename.js's load() does, or a reload briefly shows a panel the module then
//      changes under the user.

const HTML = fs.readFileSync(path.join(PUBLIC_DIR, "index.html"), "utf8");

/** The inline (no-src) script that applies saved filename settings before first paint. */
function bootScript() {
  // The nonce attribute is the literal marker on disk; serveStatic() substitutes a real one.
  const scripts = [...HTML.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  const boot = scripts.find((s) => s.includes("medal.filenameParts"));
  assert.ok(boot, "expected an inline filename boot script in index.html");
  return boot;
}

test("every inline script carries the nonce marker, and nothing else does", () => {
  // The importmap is inline too, so CSP blocks it without a nonce — which surfaces as the module
  // failing to resolve "@shared/…", not as an obvious import-map error.
  const inline = [...HTML.matchAll(/<script([^>]*)>/g)].filter(([, attrs]) => !attrs.includes("src="));
  assert.equal(inline.length, 3, "index.html should hold the importmap plus two inline scripts");
  for (const [, attrs] of inline) {
    assert.match(attrs.trim(), /nonce="%%CSP_NONCE%%"/, "every inline script must be nonce-marked");
  }
  assert.equal(HTML.split(NONCE_MARKER).length - 1, 3, "the marker must appear once per inline script, nowhere else");
});

test("the tiles in index.html are the parts in default order, all on", () => {
  const markup = [...HTML.matchAll(/<div class="part[^"]*" data-part="(\w+)"([^>]*)>/g)];
  assert.deepEqual(
    markup.map(([, part]) => part),
    DEFAULT_ORDER,
    "static tiles must be every part, in the module's order",
  );

  for (const [, part, attrs] of markup) {
    assert.match(attrs, /aria-checked="true"/, `${part} must be born included`);
    assert.match(attrs, /draggable="true"/, `${part} must be born draggable`);
    assert.match(attrs, /role="switch"/, `${part} must be a switch`);
    assert.ok(
      HTML.includes(`<span class="part-label">${PARTS[part].label}</span>`),
      `index.html must label ${part} as ${PARTS[part].label}`,
    );
  }
});

test("the date-format options in index.html are the formats in lib/filename.js", () => {
  const block = HTML.slice(HTML.indexOf('id="filename-date-format"'));
  const options = [...block.slice(0, block.indexOf("</select>")).matchAll(/<option value="(\w+)">([^<]+)<\/option>/g)];
  assert.deepEqual(
    options.map(([, value]) => value),
    Object.keys(DATE_FORMATS),
    "the dropdown must offer every format, in the module's order",
  );
  for (const [, value, label] of options) {
    assert.equal(label, DATE_FORMATS[value].label, `${value} must be labelled ${DATE_FORMATS[value].label}`);
  }
  assert.equal(options[0][2], DATE_FORMATS[DEFAULT_DATE_FORMAT].label, "the first option must be the default");
});

/** Minimal DOM stub — just enough surface for the boot script to run headless. */
function runBoot(savedParts) {
  class El {
    constructor(tag) {
      this.tag = tag;
      this.children = [];
      this.dataset = {};
      this.attrs = {};
      this.textContent = "";
      this.value = "";
      this.disabled = false;
      const on = new Set();
      this.classList = {
        contains: (name) => on.has(name),
        add: (name) => on.add(name),
        remove: (name) => on.delete(name),
        toggle: (name, enabled) => (enabled ? on.add(name) : on.delete(name)),
        _set: on,
      };
    }
    // In the real DOM this *moves* an existing child to the end, which is how the script reorders.
    appendChild(child) {
      this.children = this.children.filter((existing) => existing !== child);
      this.children.push(child);
      return child;
    }
    querySelector() {
      return { textContent: this.dataset.part };
    }
    setAttribute(key, value) {
      this.attrs[key] = value;
    }
  }

  const list = new El("div");
  list.children = DEFAULT_ORDER.map((part) => {
    const tile = new El("div");
    tile.dataset.part = part;
    return tile;
  });
  const select = new El("select");
  select.options = Object.keys(DATE_FORMATS).map((value) => ({ value }));
  select.value = DEFAULT_DATE_FORMAT;

  const byId = {
    "filename-list": list,
    "filename-date-format": select,
    "filename-reset": new El("button"),
    "filename-toggle": new El("button"),
  };
  vm.runInNewContext(bootScript(), {
    document: {
      getElementById: (id) => byId[id] || null,
      documentElement: { classList: { contains: () => false } },
    },
    localStorage: { getItem: () => (savedParts === undefined ? null : JSON.stringify(savedParts)) },
    Array,
    JSON,
    Object,
    String,
  });
  return { els: byId, list, select };
}

const tileOrder = (list) => list.children.map((tile) => tile.dataset.part);
const offParts = (list) => list.children.filter((tile) => tile.classList.contains("off")).map((tile) => tile.dataset.part);

test("a fresh load leaves the markup exactly as written", () => {
  const { list, select, els } = runBoot(undefined);
  assert.deepEqual(tileOrder(list), DEFAULT_ORDER);
  assert.deepEqual(offParts(list), []);
  assert.equal(select.value, DEFAULT_DATE_FORMAT);
  assert.equal(select.disabled, false);
  assert.equal(els["filename-reset"].disabled, true, "Reset is pointless on the defaults");
});

test("a saved order and excluded parts are applied before first paint", () => {
  const saved = { order: ["time", "date", "title", "username", "game"], enabled: ["time", "title", "game"], dateFormat: "dmy" };
  const { list, select, els } = runBoot(saved);
  assert.deepEqual(tileOrder(list), saved.order);
  assert.deepEqual(offParts(list), ["date", "username"]);
  assert.equal(select.value, "dmy");
  assert.equal(select.disabled, true, "the date format is dead while the date part is out");
  assert.equal(els["filename-reset"].disabled, false);
});

test("saved state that isn't a complete permutation is ignored, not half-applied", () => {
  // A duplicated part and a missing one. lib/filename.js's load() rejects this, so the boot script
  // must too — otherwise a reload shows an order the module immediately replaces.
  const { list, select } = runBoot({ order: ["game", "username", "title", "date", "date"], enabled: ["game"], dateFormat: "iso" });
  assert.deepEqual(tileOrder(list), DEFAULT_ORDER, "the bad order must not apply");
  assert.deepEqual(offParts(list), DEFAULT_ORDER.filter((part) => part !== "game"), "the valid enabled list still applies");
  assert.equal(select.value, "iso");
});

test("an unknown saved format is ignored", () => {
  const { select } = runBoot({ dateFormat: "beep" });
  assert.equal(select.value, DEFAULT_DATE_FORMAT);
});

test("the boot script carries no copy of the labels or the format names", () => {
  const boot = bootScript();
  const copied = [
    ...Object.values(PARTS).map((part) => part.label),
    ...Object.values(DATE_FORMATS).map((format) => format.label),
  ];
  for (const text of copied) {
    assert.equal(boot.includes(`"${text}"`), false, `${text} must come from the markup, not the script`);
  }
});
