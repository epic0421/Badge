import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { PUBLIC_DIR } from "../../src/config.js";
import { NONCE_MARKER } from "../../src/http/static.js";
import { PARTS, DATE_FORMATS, DEFAULT_ORDER, DEFAULT_DATE_FORMAT, DEFAULT_SETTINGS } from "../../shared/filename.js";

// index.html carries the filename panel's tiles and date-format options as static markup, so the
// panel is the right height on the very first paint. Two things follow, and both are tested here:
//
//   1. The markup has to match shared/filename.js's defaults. If a part or a format is added there
//      and not here, the panel is short by a tile until the module loads and the page jumps.
//   2. The markup must be *exactly* the defaults, because it's now the only thing the page paints
//      before the server's settings land. It used to be corrected by an inline script that read
//      `localStorage`; that script is gone, and the server's answer replaces it.
//
// The one piece of saved state the page still applies before first paint is whether the panel is
// open — a per-browser look-and-feel choice that has nothing to do with what files are called.

const HTML = fs.readFileSync(path.join(PUBLIC_DIR, "index.html"), "utf8");

/** The inline (no-src) scripts, in document order, as [attributes, body]. */
function inlineScripts() {
  return [...HTML.matchAll(/<script([^>]*)>([\s\S]*?)<\/script>/g)]
    .filter(([, attrs]) => !attrs.includes("src="))
    .map(([, attrs, body]) => ({ attrs, body }));
}

test("every inline script carries the nonce marker, and nothing else does", () => {
  // The importmap is inline too, so CSP blocks it without a nonce — which surfaces as the module
  // failing to resolve "@shared/…", not as an obvious import-map error.
  const inline = inlineScripts();
  assert.equal(inline.length, 2, "index.html should hold the importmap plus the panel-open script");
  for (const { attrs } of inline) {
    assert.match(attrs.trim(), /nonce="%%CSP_NONCE%%"/, "every inline script must be nonce-marked");
  }
  assert.equal(HTML.split(NONCE_MARKER).length - 1, 2, "the marker must appear once per inline script, nowhere else");
});

test("the only saved state applied before first paint is whether the panel is open", () => {
  // The settings used to be restored here too, which is what made two browsers name the same clip
  // differently. Nothing may read them before the server has been asked.
  const open = inlineScripts().find(({ body }) => body.includes("advanced-open"));
  assert.ok(open, "expected the panel-open script");
  assert.match(open.body, /localStorage\.getItem\("medal\.advancedOpen"\)/);
  assert.doesNotMatch(open.body, /filenameParts/, "the filename settings must not come from localStorage");
  assert.doesNotMatch(
    open.body,
    /filename-list|filename-date-format|filename-reset/,
    "the panel's contents are painted by the module, not by the head",
  );

  // And the old key is nowhere else in the markup either.
  assert.doesNotMatch(HTML, /medal\.filenameParts/);
});

test("the markup starts in the default state", () => {
  // The markup is what a first paint shows, so it has to be the same thing the server answers with
  // when nothing is stored — otherwise a first run paints one panel and then changes it.
  const tiles = [...HTML.matchAll(/<div class="part([^"]*)" data-part="(\w+)"[^>]*aria-checked="(\w+)"/g)];
  assert.equal(tiles.length, DEFAULT_ORDER.length, "one tile per part");
  for (const [, extra, , checked] of tiles) {
    assert.equal(extra, "", "no tile starts switched off");
    assert.equal(checked, "true", "no tile starts excluded");
  }
  assert.equal(
    /<option value="(\w+)"/.exec(HTML.slice(HTML.indexOf('id="filename-date-format"')))?.[1],
    DEFAULT_DATE_FORMAT,
    "the first option, and so the selected one, must be the default format",
  );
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

test("the date-format options in index.html are the formats in shared/filename.js", () => {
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

test("the markup holds no second copy of the settings' defaults", () => {
  // The defaults are shared/filename.js's, and both ends render from them. A word duplicated in the
  // markup is a default that eventually disagrees with the one the server uses — and the
  // disagreement shows up as a preview that doesn't match the file.
  assert.deepEqual(DEFAULT_ORDER, Object.keys(PARTS));
  assert.deepEqual([...DEFAULT_SETTINGS.enabled], DEFAULT_ORDER);
  assert.equal(DEFAULT_SETTINGS.dateFormat, DEFAULT_DATE_FORMAT);

  // The head script is the only inline code, and it carries no part names at all.
  const head = inlineScripts().map(({ body }) => body).join("\n");
  for (const part of DEFAULT_ORDER) {
    assert.equal(head.includes(`"${part}"`), false, `${part} must not be named by the head script`);
  }
});
