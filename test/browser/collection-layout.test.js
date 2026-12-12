import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { PUBLIC_DIR } from "../../src/config.js";

// The layout defects a browser audit turned up, and what each one now depends on.
//
// None of this is about how the page looks; it's about where things are and whether a thumb or a
// keyboard can reach them:
//
// 1. The summary, the progress bar and the Download button were all at the *top* of the collection
//    panel. On a queue longer than a screen — the normal case for a profile — every tick of a running
//    save happened off the bottom of the viewport, so watching progress meant scrolling back and forth.
//    They now live in a bar pinned to the bottom edge while the queue is on screen.
//
// 2. The status line sat beside **Fetch clips**, above the fold, so "Added 167 clips" arrived somewhere
//    you'd already scrolled away from. It's mirrored at the foot of the collection.
//
// 3. `.remove` was revealed by `.card:hover` with no `hover: hover` guard and hidden with `opacity: 0`.
//    On a touchscreen that left a permanently invisible but permanently tappable square in the corner of
//    every card, and it stayed in the tab order while looking like nothing at all.
//
// 4. The card's link state shared one row with the size and the date, so a refusal — a sentence —
//    wrapped against two tabular figures and read as three unrelated numbers.
//
// render.js can't be imported by `node --test` (it uses the `@shared/` import map and a real DOM), so
// its half is checked against the source, the way ./status-messages.test.js does it.

const RENDER = fs.readFileSync(path.join(PUBLIC_DIR, "js", "ui", "render.js"), "utf8");
const FETCH_FLOW = fs.readFileSync(path.join(PUBLIC_DIR, "js", "app", "fetch-flow.js"), "utf8");
const INDEX = fs.readFileSync(path.join(PUBLIC_DIR, "index.html"), "utf8");
const COLLECTION_CSS = fs.readFileSync(path.join(PUBLIC_DIR, "css", "collection.css"), "utf8");
const RESPONSIVE_CSS = fs.readFileSync(path.join(PUBLIC_DIR, "css", "responsive.css"), "utf8");
const BASE_CSS = fs.readFileSync(path.join(PUBLIC_DIR, "css", "base.css"), "utf8");

// Reads a custom property out of responsive.css the way the cascade would: the base value from
// base.css, overridden by every media block whose condition the window satisfies, in source order.
function steps(css, prop) {
  const re = /@media \((min|max)-width: (\d+)px\)[^{]*\{([\s\S]*?)\n\}/g;
  const out = [];
  for (const m of css.matchAll(re)) {
    const value = new RegExp(`${prop}:\\s*([\\d.]+)rem`).exec(m[3]);
    if (value) out.push({ when: m[1], px: Number(m[2]), rem: Number(value[1]) });
  }
  return out;
}

function pick(list, vw, fallback) {
  let rem = fallback;
  for (const s of list) {
    if (s.when === "max" ? vw <= s.px : vw >= s.px) rem = s.rem;
  }
  return rem * 16;
}

// ---- the pinned action bar ----

test("the queue's controls live in one bar, after the grid", () => {
  assert.match(INDEX, /<div id="action-bar" class="action-bar">/);
  // Everything the bar is meant to hold is inside it, not back at the top of the panel.
  const bar = INDEX.slice(INDEX.indexOf('<div id="action-bar"'), INDEX.indexOf("</div>\n      <section id=\"done-section\""));
  for (const id of ["progress", "summary", "select-all", "clear-collection-button", "save-button"]) {
    assert.ok(bar.includes(`id="${id}"`), `#${id} belongs in the action bar`);
  }
  // The old home for the summary and the buttons is gone, not merely duplicated.
  assert.doesNotMatch(INDEX, /class="head-actions"/, "the heading row no longer carries the actions");
});

test("the bar is written after the grid and before the done list", () => {
  // `position: sticky; bottom: 0` only engages once the element's own place in the flow has scrolled
  // below the fold, so a bar written above the grid would never move.
  const grid = INDEX.indexOf('id="clips"');
  const pager = INDEX.indexOf('id="pager"');
  const bar = INDEX.indexOf('id="action-bar"');
  const done = INDEX.indexOf('id="done-section"');
  assert.ok(grid < bar, "the bar follows the grid, or it can never stick");
  assert.ok(pager < bar, "…and follows the pager, so it reads as the queue's footer");
  // Being *before* the record is what lets go of it: once the queue is off the top of the screen and
  // you're reading what got saved, a pinned Download button is only something in the way.
  assert.ok(bar < done, "the bar precedes the done list so scrolling into the record releases it");
});

test("the bar floats off the bottom edge, and hides itself when there's nothing to act on", () => {
  assert.match(COLLECTION_CSS, /\.action-bar\s*\{[^}]*position:\s*sticky;[^}]*bottom:\s*1rem;/s);
  // A stuck sticky element is pinned by its *border box*, so the offset is what holds it off the
  // viewport and the margin is what reserves its space in the flow. Only having one of the two shows
  // up as either a bar flush against the bottom edge or a row of cards sitting underneath it.
  assert.match(COLLECTION_CSS, /\.action-bar\s*\{[^}]*margin-bottom:\s*1rem;/s);
  assert.match(COLLECTION_CSS, /\.action-bar\s*\{[^}]*box-shadow:\s*var\(--shadow-float\);/s);
  // An empty collection gets a pinned strip holding one disabled button and a line that repeats the
  // empty state already showing under it.
  assert.match(RENDER, /elements\.actionBar\.hidden = total === 0 && state\.done\.length === 0;/);
});

test("the progress bar shares the pinned strip with the button that becomes Cancel", () => {
  // A batch runs while you're looking at the far end of a long grid; a bar you have to scroll up for is
  // a bar you watch by scrolling back and forth.
  assert.match(COLLECTION_CSS, /\.action-bar \.progress\s*\{[^}]*order:\s*-1;[^}]*flex-basis:\s*100%/s);
  assert.match(COLLECTION_CSS, /\.action-bar \.progress\[hidden\]\s*\{\s*display:\s*none;/);
});

// ---- the status line, in two places ----

test("a status message reaches both ends of the page", () => {
  assert.match(INDEX, /<p id="status-mirror" class="status-mirror" aria-hidden="true"><\/p>/);
  // One writer, so the two can't drift apart.
  const setStatus = RENDER.slice(RENDER.indexOf("function setStatus("), RENDER.indexOf("function setCapNotice("));
  assert.match(setStatus, /elements\.statusText\.textContent = message;/);
  assert.match(setStatus, /elements\.statusMirror\.textContent = message;/);
});

test("only one of them is announced", () => {
  // The mirror exists so a message about a queue you're scrolled to the bottom of doesn't arrive above
  // the fold. Announcing the same sentence twice would be worse than the problem.
  assert.match(INDEX, /id="status"[^>]*role="status"/);
  assert.match(INDEX, /id="status-mirror"[^>]*aria-hidden="true"/);
});

// ---- the card's corner controls ----

test("the corner controls are 40px to hit and 24px to look at", () => {
  const shared = COLLECTION_CSS.slice(
    COLLECTION_CSS.indexOf(".select,\n.remove {"),
    COLLECTION_CSS.indexOf(".select::before,"),
  );
  assert.match(shared, /width:\s*40px;/);
  assert.match(shared, /height:\s*40px;/);
  // The pill you actually see is drawn on ::before, inset from the hit area.
  assert.match(COLLECTION_CSS, /\.select::before,\n\.remove::before\s*\{[^}]*inset:\s*8px;/s);
});

test("remove is hidden by visibility, not opacity", () => {
  // `opacity: 0` leaves the square clickable and in the tab order while looking like nothing.
  // `.remove` appears twice: the 40px box it shares with `.select`, and the rule that hides it. Check
  // the blocks rather than slicing, so the assertion doesn't depend on which comes first. Comments come
  // out first — the hiding rule's comment explains why `opacity: 0` *wasn't* used, and that's not a use.
  const css = COLLECTION_CSS.replace(/\/\*[\s\S]*?\*\//g, "");
  const blocks = [...css.matchAll(/(?:^|\n)\.remove \{([^}]*)\}/g)].map((m) => m[1]);
  assert.ok(blocks.length >= 2, "there should be a shared box and a hiding rule");
  assert.ok(
    blocks.some((b) => /visibility:\s*hidden;/.test(b)),
    "the control is hidden by visibility, so it also leaves the tab order",
  );
  assert.doesNotMatch(blocks.join(""), /opacity:\s*0/, "an invisible-but-clickable 40px square is a trap");
});

test("the hover reveal only applies where hover exists", () => {
  // On a touchscreen there is no hover to wait for, so the control is simply always shown there.
  assert.match(COLLECTION_CSS, /@media \(hover: hover\) \{[^}]*\.card:hover \.remove \{ visibility: visible;/s);
  assert.match(COLLECTION_CSS, /@media \(hover: none\) \{\s*\.remove \{ visibility: visible;/s);
});

test("a keyboard user can see what they're on", () => {
  // Focus reveals it even on a touch device where it's already shown — hence a separate rule rather
  // than a nested one.
  assert.match(COLLECTION_CSS, /\.remove:focus-visible \{ visibility: visible;/);
  assert.match(COLLECTION_CSS, /\.remove:focus-visible::before \{ outline: 2px solid var\(--accent\);/);
  assert.match(COLLECTION_CSS, /\.select:focus-visible::before \{ outline: 2px solid var\(--accent\);/);
});

// ---- the card's status row ----

test("a clip's link state gets a row of its own, and the row collapses when there's nothing to say", () => {
  // A refusal is a sentence; the size and the date beside it are two tabular figures. On a narrow card
  // they wrapped into a stack that read as three unrelated numbers.
  assert.match(RENDER, /const statusRow = makeElement\("div", "card-status"\);/);
  assert.match(RENDER, /statusRow\.append\(linkEl\);/);
  assert.match(RENDER, /body\.append\(makeTitle\(clip\), meta, foot, statusRow\);/);
  assert.match(COLLECTION_CSS, /\.card-status\[hidden\]\s*\{\s*display:\s*none;/);
  assert.match(RENDER, /linkEl\.parentElement\.hidden = linkEl\.classList\.contains\("ready"\);/);
});

test("the row is painted only once it exists", () => {
  // `paintLinkState` collapses the row it lives in, and it can only do that once it can see its parent.
  // Painting before `statusRow` is built left every healthy card carrying an empty flex row — a line of
  // height for a clip with nothing to report, and cards in one row that didn't line up.
  const card = RENDER.slice(RENDER.indexOf("function createClipCard("), RENDER.indexOf("function updateSummary("));
  const made = card.indexOf('makeElement("span", "clip-link-state"');
  const appended = card.indexOf("statusRow.append(linkEl)");
  const painted = card.indexOf("paintLinkState(linkEl, clip)");
  assert.ok(made < appended && appended < painted, "build, append, then paint");
});

// ---- bringing the grid into view ----

test("a fetch brings the grid back into view; a boot-time pickup does not", () => {
  // You pressed Fetch, so the page should show you what arrived. Reopening onto a walk another tab
  // started is the opposite: nothing was asked for, and stealing the scroll is hostile.
  assert.match(FETCH_FLOW, /if \(added\) revealGrid\(\);/);
  const resume = FETCH_FLOW.slice(FETCH_FLOW.indexOf("function resumeLookup("));
  assert.match(resume, /No `revealGrid\(\)` here/);
  assert.doesNotMatch(resume.slice(0, resume.indexOf("\n\n  /**")), /^\s*revealGrid\(\);/m);
});

test("revealGrid leaves the page alone when there's nothing to reveal or nowhere to go", () => {
  const fn = RENDER.slice(RENDER.indexOf("function revealGrid()"), RENDER.indexOf("/** Move to page"));
  assert.match(fn, /if \(elements\.clipsList\.hidden\) return;/);
  assert.match(fn, /if \(box\.top >= 0 && box\.top <= Math\.min\(80, innerHeight \* 0\.2\)\) return;/);
  assert.match(fn, /matchMedia\("\(prefers-reduced-motion: reduce\)"\)/);
  assert.match(fn, /behavior: smooth \? "smooth" : "auto"/);
});

// ---- the column count ----

test("the page keeps a strip of background down both sides at every width", () => {
  // The gutter is padding, not a subtraction from `max-width`, so it survives every width: a block can
  // never be wider than the window, which means the strip is still there once the column has been
  // squeezed to the full width and the cap is doing nothing.
  const app = /\.app\s*\{([^}]*)\}/.exec(BASE_CSS)[1];
  assert.match(app, /--page-gutter:\s*[\d.]+rem;/);
  assert.match(app, /padding:\s*[\d.]+rem var\(--page-gutter\)/);
  assert.match(app, /max-width:\s*calc\(var\(--content-max\)\s*\+\s*\(var\(--page-gutter\)\s*\*\s*2\)\)/);
});

test("widening the window never loses a column", () => {
  // `auto-fill` counts the columns itself, from the grid's width and the card's minimum — so those are
  // the only two inputs, and both have to be monotonic in the window width. They weren't: a second,
  // larger minimum for wide screens, paid for by a gutter that also got wider at the same breakpoint,
  // made a 901px window show three cards where a 900px one showed four.
  //
  // Rather than assert the numbers, work the count out from the stylesheet and walk the whole range.
  const grid = /\.clips\s*\{([^}]*)\}/.exec(COLLECTION_CSS)[1];
  const min = Number(/minmax\((\d+)px/.exec(grid)[1]);
  const gap = Number(/gap:\s*([\d.]+)rem/.exec(grid)[1]) * 16;
  const gutters = steps(RESPONSIVE_CSS, "--page-gutter");
  const caps = steps(RESPONSIVE_CSS, "--content-max");
  const base = Number(/--page-gutter:\s*([\d.]+)rem/.exec(BASE_CSS)[1]);
  const baseCap = Number(/--content-max:\s*([\d.]+)rem/.exec(BASE_CSS)[1]);

  let previous = 0;
  const drops = [];
  for (let vw = 300; vw <= 2560; vw += 1) {
    const gutter = pick(gutters, vw, base);
    const cap = pick(caps, vw, baseCap);
    const gridWidth = Math.min(vw - 17 - gutter * 2, cap) - 40; // 17px scrollbar, 1.25rem panel padding
    const columns = Math.max(0, Math.floor((gridWidth + gap) / (min + gap)));
    if (columns < previous) drops.push(`${vw}px: ${columns} after ${previous}`);
    previous = columns;
  }
  assert.deepEqual(drops, [], "the column count only ever goes up as the window widens");
});

test("the grid has one minimum width, so there's nothing left to keep in sync", () => {
  // The count is monotonic because there's only one number to reason about. A second `minmax` for wide
  // screens reintroduces the hazard the test above guards.
  const mins = [...COLLECTION_CSS.matchAll(/minmax\((\d+)px/g)].map((m) => m[1]);
  const overrides = [...RESPONSIVE_CSS.matchAll(/minmax\((\d+)px/g)].map((m) => m[1]);
  assert.equal(new Set(mins).size, 1, `collection.css should set one minimum, saw ${mins.join(", ")}`);
  assert.deepEqual(overrides, [], "responsive.css shouldn't override the card's minimum at all");
});

test("the wide layout opens up the grid but not the prose", () => {
  // A thumbnail grid gets better the wider it is — you're comparing clips. A disclaimer stretched across
  // 1,200px is a line nobody finishes.
  const wide = RESPONSIVE_CSS.slice(RESPONSIVE_CSS.indexOf("@media (min-width: 901px)"));
  assert.match(wide, /\.app\s*\{\s*--content-max:\s*75rem;/);
  assert.match(wide, /\.tagline,[^}]*\{\s*max-width:\s*56rem;/s);
  assert.doesNotMatch(wide, /\.add-panel/, "the links box isn't capped — it was, and it read as a regression");
});

test("the phone layout keeps the pinned bar short", () => {
  // Three stacked rows came to 180px — a fifth of a phone screen pinned to the bottom for a bar that's
  // mostly there to be out of the way. The buttons share a line; "Select all" keeps one to itself.
  const phone = RESPONSIVE_CSS.slice(RESPONSIVE_CSS.indexOf("@media (max-width: 480px)"));
  assert.match(phone, /\.action-bar-controls \{ display: grid; grid-template-columns: 1fr 1fr;/);
  assert.match(phone, /\.select-all \{ grid-column: 1 \/ -1;/);
  // A wrapped label doubles the button's height, and the bar is pinned.
  assert.match(phone, /\.action-bar \.btn \{[^}]*white-space: nowrap;/s);
});
