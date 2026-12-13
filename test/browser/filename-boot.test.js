import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { PUBLIC_DIR } from "../../src/config.js";
import { NONCE_MARKER } from "../../src/http/static.js";
import { PARTS, DATE_FORMATS, DEFAULT_ORDER, DEFAULT_DATE_FORMAT, DEFAULT_SETTINGS } from "../../shared/filename.js";

// The settings drawer is painted entirely by ui/filename-panel.js, from shared/filename.js.
//
// The panel used to be a row of draggable tiles written out in index.html, with an inline script in
// the head that restored whether the panel was open and (before that) the settings themselves from
// `localStorage`. All three of those are gone, and each removal is a thing that could quietly come
// back:
//
//   - The static tiles existed so the panel was the right height on the first paint. The drawer is
//     closed on first paint, so nobody ever saw them — and they cost a test to keep them in step with
//     the module, which is the classic shape of a duplicated source of truth.
//   - The open/closed script was a per-browser look-and-feel choice in web storage. A dialog that's
//     closed until you ask for it has no such choice to remember.
//   - The settings themselves moved to the server long ago; nothing may read them from `localStorage`
//     before the server has been asked, or two browsers name the same clip differently.
//
// What's left to test is that the CSP nonce still covers the one inline script that remains, that the
// drawer's contents really are the module's, and that the defaults still live in exactly one place.

const HTML = fs.readFileSync(path.join(PUBLIC_DIR, "index.html"), "utf8");
const PANEL = fs.readFileSync(path.join(PUBLIC_DIR, "js", "ui", "filename-panel.js"), "utf8");
const MAIN = fs.readFileSync(path.join(PUBLIC_DIR, "js", "main.js"), "utf8");

/** The inline (no-src) scripts, in document order, as [attributes, body]. */
function inlineScripts() {
  return [...HTML.matchAll(/<script([^>]*)>([\s\S]*?)<\/script>/g)]
    .filter(([, attrs]) => !attrs.includes("src="))
    .map(([, attrs, body]) => ({ attrs, body }));
}

test("the only inline script is the importmap, and it carries the nonce marker", () => {
  // The importmap is inline, so CSP blocks it without a nonce — which surfaces as the module failing
  // to resolve "@shared/…", not as an obvious import-map error.
  const inline = inlineScripts();
  assert.equal(inline.length, 1, "index.html should hold the importmap and nothing else inline");
  assert.match(inline[0].attrs.trim(), /type="importmap" nonce="%%CSP_NONCE%%"/);
  assert.equal(HTML.split(NONCE_MARKER).length - 1, 1, "the marker must appear once, nowhere else");
});

test("nothing is restored from web storage before first paint", () => {
  // The panel's open/closed state and the filename settings both used to be read here. The first is
  // meaningless for a dialog, and the second is the bug the settings moved to the server to fix.
  assert.doesNotMatch(HTML, /<script(?![^>]*src=)[^>]*>[\s\S]*?localStorage/, "no inline script touches web storage");
  assert.doesNotMatch(HTML, /medal\.advancedOpen|medal\.filenameParts/);
  // …and the migration's key is still named once only, in the sync module, so a second reader can't
  // creep back in.
  assert.doesNotMatch(MAIN, /medal\.filenameParts/);
});

test("the drawer's part rows, date formats and preview are painted by the module", () => {
  // The markup holds the containers, not the contents. A second copy of the parts or the formats in
  // the HTML is a default that eventually disagrees with the one the server uses — and the
  // disagreement shows up as a preview that doesn't match the file.
  assert.match(HTML, /<div id="filename-list" class="part-rows"><\/div>/);
  assert.match(HTML, /<select id="filename-date-format" class="select"><\/select>/);
  assert.match(HTML, /<p id="filename-preview" class="preview" aria-labelledby="preview-label"><\/p>/);

  // Every part gets a row with a checkbox, a label and two move buttons; the formats come from
  // DATE_FORMATS; the preview is built by the same function the batch uses.
  assert.match(PANEL, /list\.replaceChildren\(\n\s*\.\.\.order\.map\(\(part, position\) => \{/);
  assert.match(PANEL, /checkbox\.type = "checkbox";/);
  assert.match(PANEL, /row\.append\(checkbox, label, moveButton\("up", part, position === 0\), moveButton\("down", part, position === order\.length - 1\)\);/);
  assert.match(PANEL, /formatSelect\.replaceChildren\(\n\s*\.\.\.Object\.entries\(DATE_FORMATS\)\.map\(\(\[key, format\]\) => \{/);
  assert.match(PANEL, /preview\.textContent = `\$\{buildFilename\(SAMPLE_CLIP, current, localTimeZone\(\)\)\}\.mp4`;/);
});

test("the drawer's help text and section headings are in the markup", () => {
  // The words a user reads before they've touched anything are the page's, not the module's — they
  // describe the feature, not the settings object.
  assert.match(HTML, /<h2 id="drawer-title" class="drawer-title">Settings<\/h2>/);
  assert.match(HTML, /<h3 id="drawer-filenames-title" class="drawer-section-title">File names<\/h3>/);
  assert.match(HTML, /<p class="drawer-help">Pick the parts and their order\. Saved on the server, so every tab and device agrees\.<\/p>/);
  assert.match(HTML, /<button id="filename-reset" class="btn ghost" type="button">Reset to defaults<\/button>/);
});

test("the markup holds no second copy of the settings' defaults", () => {
  // The defaults are shared/filename.js's, and both ends render from them.
  assert.deepEqual(DEFAULT_ORDER, Object.keys(PARTS));
  assert.deepEqual([...DEFAULT_SETTINGS.enabled], DEFAULT_ORDER);
  assert.equal(DEFAULT_SETTINGS.dateFormat, DEFAULT_DATE_FORMAT);
  assert.equal(DEFAULT_DATE_FORMAT, Object.keys(DATE_FORMATS)[0], "the first option is the default");

  // The importmap is the only inline code, and it names no part.
  const inline = inlineScripts().map(({ body }) => body).join("\n");
  for (const part of DEFAULT_ORDER) {
    assert.equal(inline.includes(`"${part}"`), false, `${part} must not be named by an inline script`);
  }
});

test("the template line under the action bar is painted from the same name the preview shows", () => {
  // Once the drawer is closed, that line is the only place the template is visible — and it's the
  // thing a user compares a downloaded file against. Two builders would eventually disagree.
  assert.match(PANEL, /export function templateExample\(\) \{[\s\S]*return buildFilename\(SAMPLE_CLIP, settings\.get\(\), localTimeZone\(\)\);/);
  assert.match(MAIN, /setFilenameTemplate\(templateExample\(\)\);/);
  assert.match(HTML, /<button id="template-edit-button" class="link-button" type="button">Change in Settings<\/button>/);
});

test("the line spells a file name, extension and all", () => {
  // The sentence is a file name, and the thing on disk it's compared against has the extension. The
  // old wording ended in a full stop that did the separating between the name and the link beside it;
  // a name can't end in one, so the separator is markup now.
  const RENDER = fs.readFileSync(path.join(PUBLIC_DIR, "js", "ui", "render.js"), "utf8");
  assert.match(RENDER, /elements\.templateText\.textContent = text \? `Files are named like \$\{text\}\.mp4` : "";/);
  assert.match(HTML, /<span id="template-text"><\/span><span class="template-sep" aria-hidden="true"> · <\/span>/);
});

test("a successful save says so in the drawer, not only in the status line", () => {
  // While the drawer is open the status line is behind a backdrop, so a confirmation written there is
  // a confirmation the user can't see.
  assert.match(PANEL, /export function markFilenameSaved\(\) \{\n\s*savedNote\.textContent = "Saved";/);
  assert.match(PANEL, /savedTimer = setTimeout\(\(\) => savedNote\.classList\.remove\("show"\), 1600\);/);
  // And it's driven by the sync's *success* hook, not by `onChanged` — which also fires when a write
  // is refused, and congratulating the user for that would be the worst possible timing.
  assert.match(MAIN, /onSaved: \(\) => \{\n\s*markFilenameSaved\(\);/);
  const SYNC = fs.readFileSync(path.join(PUBLIC_DIR, "js", "app", "filename-settings.js"), "utf8");
  const send = SYNC.slice(SYNC.indexOf("async function send(settings)"));
  assert.ok(
    send.indexOf("onSaved();") > send.indexOf("announce();"),
    "the note is only rung once the server has actually taken the settings",
  );
});
