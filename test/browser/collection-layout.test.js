import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { PUBLIC_DIR } from "../../src/config.js";

// The layout the page is now built to, and the things about it that are easy to undo.
//
// The page used to be a card grid with its controls pinned to the *bottom* edge. Both halves of that
// were wrong in ways a browser audit caught: a card grid shows about four clips per screenful, so a
// 500-clip queue was 125 scrolls; and a bar stuck to the bottom of a list that's taller than the
// viewport is only reachable when you've already scrolled to the end of the thing it controls.
//
// So: rows (twelve to a page), and one sticky bar at the *top* of the queue section. What's pinned
// down here is the parts of that which a later edit can quietly break — the shared row template, the
// two independent pagers, the drawer clearing the bar's stacking context, and the phone row.
//
// render.js can't be imported by `node --test` (it uses the `@shared/` import map and a real DOM), so
// its half is checked against the source, the way ./collection-sync.test.js checks main.js.

const RENDER = fs.readFileSync(path.join(PUBLIC_DIR, "js", "ui", "render.js"), "utf8");
const DRAWER = fs.readFileSync(path.join(PUBLIC_DIR, "js", "ui", "settings-drawer.js"), "utf8");
const FETCH_FLOW = fs.readFileSync(path.join(PUBLIC_DIR, "js", "app", "fetch-flow.js"), "utf8");
const INDEX = fs.readFileSync(path.join(PUBLIC_DIR, "index.html"), "utf8");
const COLLECTION_CSS = fs.readFileSync(path.join(PUBLIC_DIR, "css", "collection.css"), "utf8");
const CONTROLS_CSS = fs.readFileSync(path.join(PUBLIC_DIR, "css", "controls.css"), "utf8");
const FILENAME_CSS = fs.readFileSync(path.join(PUBLIC_DIR, "css", "filename.css"), "utf8");
const RESPONSIVE_CSS = fs.readFileSync(path.join(PUBLIC_DIR, "css", "responsive.css"), "utf8");
const BASE_CSS = fs.readFileSync(path.join(PUBLIC_DIR, "css", "base.css"), "utf8");

/** The z-index a selector is given in `css`, or null if it sets none. */
function zIndex(css, selector) {
  const block = new RegExp(`${selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*\\{([^}]*)\\}`).exec(css);
  if (!block) return null;
  const value = /z-index:\s*(\d+)/.exec(block[1]);
  return value ? Number(value[1]) : null;
}

// ---- the sticky action bar ----

test("the queue's controls live in one bar at the top of the section", () => {
  assert.match(INDEX, /<div class="action-bar-wrap">\s*<div id="action-bar" class="action-bar">/);
  // Everything the bar is meant to hold is inside it, not scattered back through the panel.
  const bar = INDEX.slice(INDEX.indexOf('<div id="action-bar"'), INDEX.indexOf('<div id="filters"'));
  for (const id of ["queue-heading", "summary", "status", "download-button", "cancel-lookup-button", "more-button", "progress", "template-line"]) {
    assert.ok(bar.includes(`id="${id}"`), `#${id} belongs in the action bar`);
  }
  // "Select all" is the list header's, not the bar's: it labels a column.
  assert.doesNotMatch(bar, /id="select-all"/);
  // The old homes are gone rather than duplicated.
  assert.doesNotMatch(INDEX, /class="head-actions"|id="status-mirror"|id="cap-notice"/);
});

test("the bar is written before the rows, and sticks to the top", () => {
  // `position: sticky; top: 0` engages the moment the element's own place in the flow reaches the top
  // of the viewport, so a bar written *after* the list would never move — that was the old layout.
  const bar = INDEX.indexOf('id="action-bar"');
  const rows = INDEX.indexOf('id="clips"');
  const done = INDEX.indexOf('id="done-section"');
  assert.ok(bar < rows, "the bar precedes the rows, or it can never stick");
  assert.ok(bar < done, "…and precedes the record, so the queue's controls stay with the queue");

  // The wrapper is what sticks and what carries the page-coloured background, so rows pass under a
  // surface rather than through a gap in the panel.
  assert.match(COLLECTION_CSS, /\.action-bar-wrap\s*\{[^}]*position:\s*sticky;[^}]*top:\s*0;/s);
  assert.match(COLLECTION_CSS, /\.action-bar-wrap\s*\{[^}]*background:\s*var\(--bg\);/s);
});

test("the bar holds one status line, and only that line is announced", () => {
  // The bar is a running commentary in a fixed place. Making the whole thing live would read the
  // heading, the summary and the button label aloud on every poll.
  assert.match(INDEX, /id="status"[^>]*role="status"[^>]*aria-live="polite"/);
  assert.doesNotMatch(INDEX, /class="action-bar"[^>]*aria-live|id="summary"[^>]*aria-live/);
  // One writer, one element.
  const setStatus = RENDER.slice(RENDER.indexOf("function setStatus("), RENDER.indexOf("// ---- the error banner ----"));
  assert.match(setStatus, /elements\.statusText\.textContent = message \?\? "";/);
});

test("the progress bar sits inside the bar, under the buttons", () => {
  // A batch runs while you're looking at the far end of a long queue; a bar you have to scroll up for
  // is a bar you watch by scrolling back and forth.
  assert.match(COLLECTION_CSS, /\.action-bar \.progress \{[^}]*grid-column: 1 \/ -1;/s);
  assert.match(INDEX, /<div id="progress" class="progress" hidden>\s*<div class="progress-track">\s*<div id="progress-fill" class="progress-fill" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0">/);
});

test("the bar's buttons are the actions for the state the page is in", () => {
  // Idle → "Download N"; downloading → "Cancel download". One button that changes what it is, rather
  // than two buttons where one is always dead.
  assert.match(RENDER, /function setSaveButtonMode\(mode\) \{/);
  assert.match(RENDER, /elements\.downloadLabel\.textContent = "Cancel download";/);
  assert.match(RENDER, /elements\.downloadButton\.classList\.toggle\("danger-outline", cancel\);/);
  // The count on the button is the count a press would take, so the two can't disagree.
  assert.match(RENDER, /elements\.downloadLabel\.textContent = chosen\.length === 1 \? "Download 1" : `Download \$\{chosen\.length\}`;/);
  // A lookup gets its own control, in the bar rather than beside the box (which is collapsed while a
  // job runs), because the bar is where the count the job is changing is shown.
  assert.match(RENDER, /function setLookupButtonMode\(mode\) \{\n\s*elements\.cancelLookupButton\.hidden = mode !== "cancel";/);
});

test("the more menu holds Clear queue, and closes on Escape and outside click", () => {
  assert.match(INDEX, /id="more-button"[^>]*aria-haspopup="menu"[^>]*aria-expanded="false"[^>]*aria-controls="more-menu"/);
  assert.match(INDEX, /id="more-menu" class="menu" role="menu" hidden>\s*<button id="clear-queue-button" class="menu-item" type="button" role="menuitem">Clear queue<\/button>/);
  assert.match(RENDER, /function setMenu\(open\) \{[\s\S]*elements\.clearQueueButton\.focus\(\);/);
  assert.match(RENDER, /if \(event\.key === "Escape"\) \{\n\s*event\.stopPropagation\(\);\n\s*setMenu\(false\);\n\s*elements\.moreButton\.focus\(\);/);
  assert.match(RENDER, /document\.addEventListener\("pointerdown", \(event\) => \{\n\s*if \(menuOpen && !event\.target\.closest\("\.more-wrap"\)\) setMenu\(false\);/);
  // Arrow keys, because `role="menu"` promises them.
  assert.match(RENDER, /if \(event\.key !== "ArrowDown" && event\.key !== "ArrowUp"\) return;/);
});

// ---- the rows ----

test("both lists share one row template, so their columns line up", () => {
  // The done list leaves the tick column empty rather than dropping it. Dropping a column would make
  // the two lists' rows sit at different x's, which reads as two unrelated tables.
  const shared = /\.list-head,\n\.row \{ display: grid; grid-template-columns: ([^;]+);/s.exec(COLLECTION_CSS);
  assert.ok(shared, "the header and the rows must share one grid template");
  assert.equal(shared[1].trim(), "2.5rem 76px minmax(0, 1fr) 5.5rem 7.5rem auto");
  // …and one builder, because two copies of the markup is how a change lands on one list only.
  assert.match(RENDER, /function renderRow\(clip, mode\) \{/);
  assert.match(RENDER, /elements\.clipsList\.replaceChildren\(\.\.\.pageClips\.map\(\(clip\) => renderRow\(clip, "queue"\)\)\);/);
  assert.match(RENDER, /elements\.doneList\.replaceChildren\(\.\.\.pageClips\.map\(\(clip\) => renderRow\(clip, "done"\)\)\);/);
  assert.doesNotMatch(RENDER, /function createClipCard|function renderCard/, "the card grid is gone, not merely unused");
});

test("there is no cards-versus-rows toggle anywhere", () => {
  assert.doesNotMatch(INDEX, /view-toggle|layout-toggle|data-view=/);
  assert.doesNotMatch(RENDER, /viewMode|setView|cardsOnly|rowsOnly/);
  assert.doesNotMatch(BASE_CSS + COLLECTION_CSS, /\.clips\s*\{/, "the card grid's container is gone from the CSS too");
});

test("the header row labels the columns, and its checkbox speaks for the whole queue", () => {
  const head = INDEX.slice(INDEX.indexOf('<div id="list-head"'), INDEX.indexOf('<div id="clips"'));
  for (const label of ["Clip", "Title", "Size", "State"]) {
    assert.ok(head.includes(`>${label}<`), `the header should name the ${label} column`);
  }
  // "Select all" over a 540-clip queue that's showing twelve of them is a control whose label has to
  // say what it actually covers.
  assert.match(RENDER, /elements\.selectAll\.setAttribute\("aria-label", `Select all \$\{total\.toLocaleString\("en-US"\)\} clips in the queue`\);/);
  assert.match(RENDER, /elements\.selectAll\.indeterminate = chosen\.length > 0 && chosen\.length < total;/);
});

test("a row's controls are 44px to hit and always visible", () => {
  // The old card hid its remove button behind `:hover` with `opacity: 0`, which on a touchscreen left
  // an invisible square that was still tappable and still in the tab order.
  assert.match(COLLECTION_CSS, /\.row-action \{[^}]*width: var\(--tap\);[^}]*height: var\(--tap\);/s);
  assert.doesNotMatch(COLLECTION_CSS, /\.row-action[^{]*\{[^}]*opacity:\s*0;/s);
  assert.doesNotMatch(COLLECTION_CSS, /:hover \.row-action/, "nothing is revealed by hover any more");
  // Focus is visible on everything, from one rule.
  assert.match(BASE_CSS, /:focus-visible \{ outline: 2px solid var\(--accent\); outline-offset: 2px; \}/);
});

test("every state badge carries words, so colour is never the only signal", () => {
  assert.match(RENDER, /if \(state === "downloading"\) \{[\s\S]*return percent === null \? "Downloading" : `Downloading \$\{percent\}%`;/);
  for (const text of ['return "Failed";', 'return "Done";', 'return "Waiting for link";', 'return "Queued";']) {
    assert.ok(RENDER.includes(text), `the badge needs ${text}`);
  }
  // And the phone's inline copy of the badge is painted from the same string.
  assert.match(RENDER, /entry\.inlineBadge\.textContent = text;/);
});

test("a downloading row carries its own bar, and no row is rebuilt to move one", () => {
  assert.match(RENDER, /const progress = makeElement\("div", "row-progress"\);/);
  assert.match(COLLECTION_CSS, /\.row-progress\s*\{[^}]*position:\s*absolute;/s);
  // A poll that only changes a number repaints the parts it changed. Rebuilding twelve rows every
  // second and a half would drop the checkbox a user is aiming at.
  assert.match(RENDER, /function paintRow\(clip, entry = rows\.get\(clip\)\) \{/);
  assert.match(RENDER, /function repaintRows\(\) \{\n\s*for \(const \[clip, entry\] of rows\) paintRow\(clip, entry\);/);
});

test("user-supplied text reaches the page as text, never as markup", () => {
  // A clip title is Medal's text. `innerHTML` there is an XSS hole, and a template string that
  // interpolates one into markup is the same hole with more steps.
  // Comments come out first: the file explains, in prose, why `innerHTML` isn't used, and that
  // sentence must not read as a use of it.
  assert.doesNotMatch(RENDER.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^[ \t]*\/\/.*$/gm, ""), /innerHTML|outerHTML|insertAdjacentHTML/);
  assert.match(RENDER, /const title = makeElement\("span", "row-title"\);[\s\S]*title\.textContent = clip\.title \|\| clip\.link \|\| "Untitled clip";/);
  // Truncated lines carry the whole text in a title attribute, set rather than interpolated.
  assert.match(RENDER, /title\.setAttribute\("title", clip\.title \|\| clip\.link \|\| ""\);/);
  assert.match(RENDER, /entry\.sub\.setAttribute\("title", sub\);/);
});

test("a failed row says why in a sentence the page wrote, not the server's log line", () => {
  assert.match(RENDER, /const reason = state === "failed" \? failureSentence\(clip\.failedMessage\) : "";/);
  for (const copy of ["Link expired. Retry later.", "Needs a Medal login.", "Network timeout. Retry.", "Clip removed by its owner. Retrying will not help."]) {
    assert.ok(RENDER.includes(`"${copy}"`), `FAILURE_COPY should map to ${copy}`);
  }
  // Anything unrecognised is passed through rather than replaced by something vaguer.
  assert.match(RENDER, /export function failureSentence\(message\) \{[\s\S]*return text;/);
});

// ---- the two pagers ----

test("both lists page by twelve, each with its own counter", () => {
  assert.match(RENDER, /const PAGE_SIZE = 12;/);
  // Two counters, because turning a page in the record must not move the queue the user is working on.
  assert.match(RENDER, /let page = 0;\n\s*let donePage = 0;/);
  assert.match(RENDER, /elements\.donePagerPrev\.onclick = \(\) => applyDonePage\(donePage - 1\);/);
  assert.match(RENDER, /elements\.donePagerNext\.onclick = \(\) => applyDonePage\(donePage \+ 1\);/);
  // renderDone() bails out when the rows already match state.done, so moving the page has to mark them
  // stale itself. Without that, Prev and Next moved a counter nothing read and the rows sat still.
  assert.match(
    RENDER,
    /function applyDonePage\(n\) \{[\s\S]*?\n\s*doneDirty = true;\n\s*renderDone\(\);\n\s*\}/,
    "applyDonePage must set doneDirty before repainting, or the done pager's buttons do nothing",
  );
  // The queue's pager never touches the done list's page, or vice versa.
  const queuePager = RENDER.slice(RENDER.indexOf("elements.pagerPrev.onclick"), RENDER.indexOf("/** The line under the bar"));
  assert.doesNotMatch(queuePager, /donePage/);
  const donePager = RENDER.slice(RENDER.indexOf("elements.donePagerPrev.onclick"), RENDER.indexOf("// ---- the \"more\" menu ----"));
  assert.doesNotMatch(donePager, /[^d]page [-+]= 1/);
});

test("a pager hides when everything fits, and says what it's showing", () => {
  assert.match(RENDER, /function renderPager\(nav, info, prev, next, shown, total, current\) \{\n\s*const show = total > PAGE_SIZE;\n\s*nav\.hidden = !show;/);
  assert.match(RENDER, /info\.textContent = `Showing \$\{from \+ 1\} to \$\{from \+ shown\} of \$\{total\.toLocaleString\("en-US"\)\}`;/);
  assert.match(RENDER, /prev\.disabled = current === 0;\n\s*next\.disabled = current >= Math\.ceil\(total \/ PAGE_SIZE\) - 1;/);
  assert.match(INDEX, /<nav id="done-pager" class="pager" aria-label="Done list pages" hidden>/);
});

test("a narrower view resets to the first page", () => {
  // The page you were on may not exist any more once the list has shrunk.
  assert.match(RENDER, /function onFilterChanged\(\) \{[\s\S]*page = 0; \/\/ a narrower list means the page you were on may not exist any more/);
  assert.match(RENDER, /button\.onclick = \(\) => \{\n\s*chip = key;\n\s*page = 0;/);
});

// ---- the chips, the bulk bar and the finished card ----

test("the state chips carry counts and are buttons with aria-pressed", () => {
  assert.match(RENDER, /const CHIPS = \[\n\s*\{ key: "all", label: "All" \},[\s\S]*\{ key: "waiting", label: "Waiting for link" \},\n\s*\];/);
  assert.match(RENDER, /button\.setAttribute\("aria-pressed", String\(chip === key\)\);/);
  // The counts come from the same pass that draws the badges, so a chip can't disagree with a row —
  // and no new request is involved.
  assert.match(RENDER, /function stateCounts\(\) \{[\s\S]*for \(const clip of state\.clips\) counts\[clipState\(clip\)\] \+= 1;/);
  assert.match(RENDER, /function matchesChip\(clip\) \{\n\s*return chip === "all" \|\| clipState\(clip\) === chip;/);
});

test("the Failed chip brings up a bulk bar that acts on every failure, not just this page", () => {
  assert.match(RENDER, /const show = chip === "failed" && failed\.length > 0;/);
  assert.match(RENDER, /const failedClips = \(\) => state\.clips\.filter\(\(clip\) => clip\.failed === true\);/);
  assert.match(INDEX, /<div id="bulk-bar" class="bulk-bar" hidden>\s*<p id="bulk-text" class="bulk-text"><\/p>/);
  // The page can't tell a failure that would succeed on a retry from one that never will, so the
  // sentence says only what it knows. See the note in renderBulkBar.
  assert.match(RENDER, /elements\.bulkText\.textContent = `\$\{failed\.length\} clip\$\{failed\.length === 1 \? "" : "s"\} failed\.`;/);
});

test("removing every failure is one operation, not a queue of them", () => {
  assert.match(fs.readFileSync(path.join(PUBLIC_DIR, "js", "app", "collection.js"), "utf8"), /const removeClips = \(clips\) => \{[\s\S]*send\(\{ op: "remove", links \}\);/);
  assert.match(fs.readFileSync(path.join(PUBLIC_DIR, "js", "main.js"), "utf8"), /grid\.removeClips\(failed\);/);
});

test("the finished card is a state, not a celebration", () => {
  assert.match(INDEX, /<div id="finished" class="finished" hidden>/);
  // Same surface as every other panel — a green success card would be the loudest thing on the page
  // for the one state that needs no action.
  const block = /\.finished \{([^}]*)\}/.exec(COLLECTION_CSS)[1];
  // A neutral surface and a neutral border — the same pair every other panel and row is drawn with.
  assert.match(block, /background:\s*var\(--surface-2\);/);
  assert.match(block, /border:\s*1px solid var\(--border-strong\);/);
  assert.doesNotMatch(block, /accent|danger|--warn/, "a tinted card would be the loudest thing on the page");
  // "Nothing left to do" means nothing *ticked*, not an empty queue.
  assert.match(RENDER, /const show = state\.done\.length > 0 && chosen\.length === 0;/);
  // Only the numbers the page actually has.
  assert.match(RENDER, /if \(failed\.length\) parts\.push\(`\$\{failed\.length\} failed`\);/);
  assert.match(RENDER, /if \(size\) parts\.push\(`\$\{formatBytes\(size\)\} in total`\);/);
});

// ---- the settings drawer ----

test("the drawer and its backdrop clear the sticky bar and the menu", () => {
  const bar = zIndex(COLLECTION_CSS, ".action-bar-wrap");
  const menu = zIndex(CONTROLS_CSS, ".menu");
  const backdrop = zIndex(FILENAME_CSS, ".drawer-backdrop");
  const drawer = zIndex(FILENAME_CSS, ".drawer");
  assert.ok(bar !== null && menu !== null, "the bar and the menu both need a stacking level");
  assert.ok(backdrop > menu && backdrop > bar, "a bar showing through the dimming is a bar you can still click");
  assert.ok(drawer > backdrop, "the drawer is above its own backdrop");
});

test("the drawer behaves like a dialog rather than a fixed div", () => {
  assert.match(INDEX, /<div id="settings-drawer" class="drawer" role="dialog" aria-modal="true" aria-labelledby="drawer-title" hidden>/);
  assert.match(INDEX, /<button id="drawer-close" class="icon-button" type="button" aria-label="Close settings"/);
  // Focus in, focus back out, Escape closes, Tab can't walk out, page can't scroll.
  assert.match(DRAWER, /lastFocus = opener \?\? document\.activeElement;/);
  assert.match(DRAWER, /\(focusables\(\)\[0\] \?\? closeButton\)\.focus\(\);/);
  assert.match(DRAWER, /if \(lastFocus\?\.isConnected\) lastFocus\.focus\(\);/);
  assert.match(DRAWER, /if \(event\.key === "Escape"\) \{\n\s*event\.preventDefault\(\);\n\s*close\(\);/);
  assert.match(DRAWER, /if \(event\.key !== "Tab"\) return;/);
  assert.match(DRAWER, /documentElement\.classList\.add\("drawer-open"\);/);
  assert.match(DRAWER, /documentElement\.classList\.remove\("drawer-open"\);/);
  assert.match(DRAWER, /backdrop\.onclick = close;/);
  // The bar's "Change this in Settings" opens the same dialog the masthead's button does.
  const main = fs.readFileSync(path.join(PUBLIC_DIR, "js", "main.js"), "utf8");
  assert.match(main, /openers: \[document\.getElementById\("settings-button"\), templateEditButton\]/);
});

test("the drawer is 440px on desktop and the whole screen on a phone", () => {
  assert.match(FILENAME_CSS, /\.drawer \{\n\s*position: fixed;\n\s*top: 0;\n\s*right: 0;[^}]*width: 440px;/s);
  assert.match(FILENAME_CSS, /\.drawer-backdrop \{[^}]*background: rgba\(0, 0, 0, 0\.6\);/s);
  const phone = RESPONSIVE_CSS.slice(RESPONSIVE_CSS.indexOf("@media (max-width: 640px)"));
  assert.match(phone, /\.drawer \{ width: 100%; height: 100%; border-left: 0; \}/);
  // Its heading stays reachable while the file-name list scrolls under it.
  assert.match(FILENAME_CSS, /\.drawer-head \{\n\s*position: sticky;\n\s*top: 0;/s);
});

// ---- the phone layout ----

test("the phone row is checkbox, text, remove — with the badge and size moved into the text", () => {
  const phone = RESPONSIVE_CSS.slice(RESPONSIVE_CSS.indexOf("@media (max-width: 640px)"));
  assert.match(phone, /\.list-head,\n\s*\.row \{ grid-template-columns: 2\.5rem minmax\(0, 1fr\) auto; \}/);
  const hidden = /\.list-head \.cell-thumb,\n\s*\.list-head \.cell-size,\n\s*\.list-head \.cell-state,\n\s*\.row > \.cell-thumb,\n\s*\.row > \.cell-size,\n\s*\.row > \.cell-state \{ display: none; \}/.exec(phone);
  assert.ok(hidden, "the thumbnail, size and state columns are dropped below 640px — in both lists");
  assert.match(phone, /\.row-inline \{ display: flex; \}/);
  // The inline line only exists below 640px, and is hidden by an explicit rule above it rather than
  // by never being painted.
  assert.match(RESPONSIVE_CSS, /\.row-inline \{ display: none; align-items: center; gap: 0\.5rem; \}/);
  assert.match(RESPONSIVE_CSS, /@media \(min-width: 641px\) \{\n\s*\.row-inline \{ display: none !important; \}/);
});

test("the phone keeps the bar sticky, the primary action full-width, and the chips on one line", () => {
  const phone = RESPONSIVE_CSS.slice(RESPONSIVE_CSS.indexOf("@media (max-width: 640px)"));
  // The wrapper still sticks — it's the bar's contents that change, not its position.
  assert.doesNotMatch(phone, /\.action-bar-wrap \{[^}]*position: static/s);
  assert.match(phone, /\.action-bar-controls \.btn\.primary,\n\s*\.action-bar-controls \.btn\.danger-outline \{ flex: 1; min-width: 0; \}/);
  // A wrapped label doubles the button's height, and the bar is pinned.
  assert.match(phone, /\.action-bar \.btn \{ white-space: nowrap; \}/);
  assert.match(phone, /\.chips \{ overflow-x: auto;/);
  assert.doesNotMatch(phone, /\.chips \{[^}]*flex-wrap: wrap/);
});

test("the page keeps a strip of background down both sides at every width", () => {
  // The gutter is padding, not a subtraction from `max-width`, so it survives every width: a block can
  // never be wider than the window, which means the strip is still there once the column has been
  // squeezed to the full width and the cap is doing nothing.
  const app = /\.app\s*\{([^}]*)\}/.exec(BASE_CSS)[1];
  assert.match(app, /--page-gutter: 1\.5rem;/);
  assert.match(app, /max-width: calc\(var\(--content-max\) \+ \(var\(--page-gutter\) \* 2\)\)/);
  assert.match(RESPONSIVE_CSS, /\.app \{ --page-gutter: 1rem; padding-top: 1rem; gap: 0\.75rem; \}/);
});

// ---- bringing the list into view ----

test("a fetch brings the list back into view; a boot-time pickup does not", () => {
  // You pressed Add, so the page should show you what arrived. Reopening onto a walk another tab
  // started is the opposite: nothing was asked for, and stealing the scroll is hostile.
  assert.match(FETCH_FLOW, /if \(added\) revealGrid\(\);/);
  const resume = FETCH_FLOW.slice(FETCH_FLOW.indexOf("function resumeLookup("));
  assert.match(resume, /No `revealGrid\(\)` here/);
  assert.doesNotMatch(resume.slice(0, resume.indexOf("\n\n  /**")), /^\s*revealGrid\(\);/m);
});

test("revealGrid leaves the page alone when there's nothing to reveal or nowhere to go", () => {
  const fn = RENDER.slice(RENDER.indexOf("function revealGrid()"), RENDER.indexOf("/** Move to page"));
  assert.match(fn, /if \(elements\.clipsList\.hidden\) return;/);
  assert.match(fn, /matchMedia\("\(prefers-reduced-motion: reduce\)"\)/);
  assert.match(fn, /behavior: smooth \? "smooth" : "auto"/);
});
