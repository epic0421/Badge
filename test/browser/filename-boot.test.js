import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { PUBLIC_DIR } from "../../src/config.js";
import { readRendererSource } from "../helpers/ui-source.mjs";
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
//   - The panel's open/closed state was a per-browser look-and-feel choice in web storage. A dialog
//     that's closed until you ask for it has no such choice to remember.
//   - The settings themselves moved to the server long ago; nothing may read them from `localStorage`
//     before the server has been asked, or two browsers name the same clip differently.
//
// There is one thing worth restoring before the first paint, and it is not any of those: whether the
// queue's "Done" fold is open. It's per-tab, it changes the height of a section on the page, and the
// server can't know it — so it's the one fact that needs a script rather than src/http/boot-state.js.
// It's split across two scripts: one in the head that turns the chevron on <html> before the section
// is parsed, and one after the section that opens the body and the toggle, which is the first point
// those elements exist.
//
// What's left to test is that the CSP nonce covers every inline script, that the drawer's contents
// really are the module's, that the defaults still live in exactly one place, and that the fold script
// stays the small thing it is.

const HTML = fs.readFileSync(path.join(PUBLIC_DIR, "index.html"), "utf8");
const PANEL = fs.readFileSync(path.join(PUBLIC_DIR, "js", "ui", "filename-panel.js"), "utf8");
const MAIN = fs.readFileSync(path.join(PUBLIC_DIR, "js", "main.js"), "utf8");

/** The inline (no-src) scripts, in document order, as [attributes, body]. */
function inlineScripts() {
  return [...HTML.matchAll(/<script([^>]*)>([\s\S]*?)<\/script>/g)]
    .filter(([, attrs]) => !attrs.includes("src="))
    .map(([, attrs, body]) => ({ attrs, body }));
}

test("every inline script carries the nonce marker", () => {
  // Inline scripts are blocked by CSP without a nonce, and the failure looks different for each: the
  // import map failing means the module can't resolve "@shared/…", the head script failing means the
  // Done chevron flashes back to pointing down on every refresh, and the fold script failing means the
  // Done section opens a second after the paint it was supposed to match.
  const inline = inlineScripts();
  assert.equal(inline.length, 3, "index.html should hold the importmap, the head fold script and the Done-fold script");
  assert.match(inline[0].attrs.trim(), /type="importmap" nonce="%%CSP_NONCE%%"/);
  assert.match(inline[1].attrs.trim(), /^nonce="%%CSP_NONCE%%"$/, "the head script that turns the chevron");
  assert.match(inline[2].attrs.trim(), /^nonce="%%CSP_NONCE%%"$/, "the script that opens the fold's body");
  assert.equal(HTML.split(NONCE_MARKER).length - 1, 3, "the marker must appear once per inline script, nowhere else");
});

test("the fold and finished-card dismissal are restored before first paint", () => {
  // These per-tab preferences are invisible to the server and change the page's height. Everything
  // else the page needs to know before it paints comes from src/http/boot-state.js instead.
  const [head, fold] = inlineScripts().slice(1);

  // The chevron turns off a class on <html>, set before the section is parsed. It used to be a class
  // on the section itself, added by the script below it, and that meant the arrow was painted pointing
  // down and then snapped to 90 degrees — a one-frame flash on every refresh with the fold open.
  assert.match(head.body, /sessionStorage\.getItem\("medal\.doneOpen"\) === "1"/);
  assert.match(head.body, /document\.documentElement\.classList\.add\("done-open"\);/);

  // The body and the toggle are opened by the script after the section, which is the first point they
  // exist. It no longer touches the section's class — the chevron is the head script's now.
  assert.match(fold.body, /sessionStorage\.getItem\("medal\.doneOpen"\) === "1"/);
  assert.match(fold.body, /document\.getElementById\("done-toggle"\)\.setAttribute\("aria-expanded", "true"\);/);
  assert.match(fold.body, /document\.getElementById\("done-body"\)\.hidden = false;/);
  assert.doesNotMatch(fold.body, /done-section/, "the section's own class is no longer restored here");

  // Neither script ever *closes* the fold. The renderer owns the fold's contents, and a second writer
  // that could close it is a fight with `paintDoneOpen` in ui/render.js. The finished card, however,
  // is hidden here when this tab previously dismissed it, before the browser paints it.
  assert.doesNotMatch(head.body, /classList\.remove|aria-expanded", "false"/);
  assert.doesNotMatch(fold.body, /classList\.remove|aria-expanded", "false"/);
  assert.match(fold.body, /sessionStorage\.getItem\("medal\.finishedDismissed"\) === "1"/);
  assert.match(fold.body, /document\.getElementById\("finished"\)\.hidden = true;/);

  // Each key is named once per restoring script and once in the renderer that writes it.
  assert.equal(HTML.split("medal.doneOpen").length - 1, 2, "the fold's key is named once per restoring script");
  assert.equal(HTML.split("medal.finishedDismissed").length - 1, 1, "the dismissal key has one inline reader");
  const RENDER = readRendererSource();
  assert.match(RENDER, /const DONE_OPEN_KEY = "medal\.doneOpen";/);
  assert.match(RENDER, /const FINISHED_DISMISSED_KEY = "medal\.finishedDismissed";/);
});

test("nothing is restored from localStorage before first paint", () => {
  // The filename settings used to be read here, which is the bug the settings moved to the server to
  // fix: two browsers naming the same clip differently. The fold script above reads sessionStorage,
  // which is per-tab and holds a look-and-feel choice rather than a naming rule.
  assert.doesNotMatch(HTML, /<script(?![^>]*src=)[^>]*>[\s\S]*?localStorage/, "no inline script touches localStorage");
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
  assert.match(PANEL, /preview\.textContent = `\$\{buildFilename\(previewClip\(\), current, localTimeZone\(\)\)\}\.mp4`;/);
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
  assert.match(PANEL, /export function templateExample\(\) \{[\s\S]*return buildFilename\(previewClip\(\), settings\.get\(\), localTimeZone\(\)\);/);
  assert.match(MAIN, /setFilenameTemplate\(templateExample\(\)\);/);
  assert.match(HTML, /<button id="template-edit-button" class="link-button" type="button">Change in Settings<\/button>/);
});

test("the line spells a file name, extension and all", () => {
  // The sentence is a file name, and the thing on disk it's compared against has the extension. The
  // old wording ended in a full stop that did the separating between the name and the link beside it;
  // a name can't end in one, so the separator is markup now.
  const RENDER = readRendererSource();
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
  const send = SYNC.slice(SYNC.indexOf("async function send(settings"));
  assert.ok(
    send.indexOf("onSaved();") > send.indexOf("announce();"),
    "the note is only rung once the server has actually taken the settings",
  );
});
