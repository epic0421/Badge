import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

import { PUBLIC_DIR } from "../../src/config.js";

// The inline boot script in index.html paints the Advanced panel before first paint so a reload
// doesn't flash an empty panel. It has to reproduce every piece of state the module later sets —
// including the date-format dropdown's disabled state. When it only set the value, a reload with
// the date part excluded showed the dropdown enabled for a beat until the module disabled it.

const HTML = fs.readFileSync(path.join(PUBLIC_DIR, "index.html"), "utf8");

/** The inline (no-src) boot script that seeds the filename panel. */
function bootScript() {
  const scripts = [...HTML.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  const boot = scripts.find((s) => s.includes("medal.filenameParts"));
  assert.ok(boot, "expected an inline filename boot script in index.html");
  return boot;
}

/** Minimal DOM stub — just enough surface for the boot script to run headless. */
function runBoot(savedParts) {
  class El {
    constructor(tag) {
      this.tag = tag;
      this.children = [];
      this.dataset = {};
      this.attrs = {};
      this.className = "";
      this.textContent = "";
      this.value = "";
      this.disabled = false;
    }
    appendChild(c) { this.children.push(c); return c; }
    append(...cs) { cs.forEach((c) => this.children.push(c)); }
    setAttribute(k, v) { this.attrs[k] = v; }
  }
  const byId = {};
  for (const id of ["filename-list", "filename-date-format", "filename-preview", "filename-reset", "filename-toggle"]) {
    byId[id] = new El("div");
  }
  const sandbox = {
    document: {
      getElementById: (id) => byId[id] || null,
      createElement: (tag) => new El(tag),
      documentElement: { classList: { contains: () => false } },
    },
    localStorage: { getItem: () => (savedParts === undefined ? null : JSON.stringify(savedParts)) },
    window: {},
  };
  vm.runInNewContext(bootScript(), sandbox);
  return byId;
}

test("boot script disables the date-format dropdown when the date part is left out", () => {
  const els = runBoot({ order: ["game", "username", "title", "date", "time"], enabled: ["game", "username", "title", "time"], dateFormat: "iso" });
  assert.equal(els["filename-date-format"].disabled, true, "dropdown must be born disabled when date is excluded");
});

test("boot script leaves the date-format dropdown enabled when the date part is on", () => {
  const els = runBoot({ order: ["game", "username", "title", "date", "time"], enabled: ["game", "username", "title", "date", "time"], dateFormat: "iso" });
  assert.equal(els["filename-date-format"].disabled, false, "dropdown must be enabled when date is included");
});

test("boot script leaves the date-format dropdown enabled on a fresh load", () => {
  // No saved state: the default set includes the date part, so the dropdown is live.
  const els = runBoot(undefined);
  assert.equal(els["filename-date-format"].disabled, false);
});
