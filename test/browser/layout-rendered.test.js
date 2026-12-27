import { before, after, test } from "node:test";
import assert from "node:assert/strict";

import { findChrome, openBrowser } from "../helpers/browser.mjs";
import { startServer } from "../helpers/server.mjs";

// The layout guarantees, read off the rendered page rather than out of the stylesheet's text.
//
// These used to be regexes over `public/css/*.css`. That worked, but it tested the wrong thing: a rule
// can match a regex and still not apply (a later rule wins, the selector doesn't match the markup the
// renderer builds, the property is overridden by a shorthand), and a rule can be deleted while the
// behaviour it guarded survives in another file. So the checks below ask Chrome what a real element
// computes to, at desktop and at phone width, against the real server with a fake Medal.
//
// What stays in ./queue-layout.test.js is what only a text check can say: that a dead selector, a
// removed element id, or a second breakpoint isn't hiding somewhere.
//
// A machine with no browser skips the file rather than failing it. The project installs no dependencies,
// so it can't install a browser either; GitHub's runners ship Chrome, and every dev machine that has
// ever run the browser tests has had one.

const DESKTOP = { width: 1280, height: 900 };
const PHONE = { width: 390, height: 844 };

const link = (i) => `https://medal.tv/clips/1aaaaaaaaaaaaa${i}`;
const card = (i) => ({
  link: link(i),
  url: `https://cdn.medal.tv/mediac/1aaaaaaaaaaaaa${i}.mp4?auth=exp=9999999999~hmac=abc`,
  title: `Clip ${i}`,
  game: "FakeGame",
  username: "exampleuser",
  date: "2026-01-01T00:00:00.000Z",
  thumbnail: "",
  size: 4096,
  probed: true,
});

const clipIdOf = (href) => /clips\/([^/?#]+)/.exec(href)?.[1] ?? "";

/**
 * The fake Medal answers a size probe with a `content-range` for a 16-byte file, so a card that
 * arrives without a size ends up `probed` with a real number. A card that must read as "still
 * calculating" is one the page hasn't asked about yet, which is what `op: add` gives us.
 */
const unprobed = (i) => ({ ...card(i), size: 0, probed: false });

let server;
let browser;
let page;
let origin;

/**
 * A machine with no Chrome binary skips these rather than passing them. The project installs no
 * dependencies and so can't install a browser either; the driver finds one that's already there.
 */
const NO_BROWSER = findChrome() ? false : "no Chrome binary on this machine";

before(async () => {
  if (NO_BROWSER) return;
  server = await startServer();
  origin = server.origin;
  browser = await openBrowser(DESKTOP);
  page = browser.page;
  await page.goto(`${origin}/`);
});

after(async () => {
  await browser?.close();
  server?.stop();
});

/**
 * Empties the queue, queues `clips`, and reloads, so every case starts from a cold page looking at
 * exactly the clips it named. The queue is the server's, so without the DELETE a case would inherit
 * the last one's — and a clip already queued is skipped rather than added twice.
 */
async function queue(clips = [card(0), card(1)]) {
  await fetch(`${origin}/queue`, { method: "DELETE" });
  if (clips.length) {
    const res = await fetch(`${origin}/queue`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ op: "add", clips }),
    });
    assert.equal(res.status, 200);
  }
  await page.reload();
  await page.waitForSelector("body");
  if (clips.length) await page.waitForSelector("#clips .row");
}

/** Saves every queued clip, which empties the queue and fills the record. */
async function saveQueued() {
  const clips = (await (await fetch(`${origin}/queue`)).json()).clips;
  const res = await fetch(`${origin}/download`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(clips.map((clip) => clip.link)),
  });
  const { job } = await res.json();
  for (let i = 0; i < 300; i += 1) {
    const status = await (await fetch(`${origin}/download?job=${job}`)).json();
    if (!status.running) return status;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("the save never finished");
}

/**
 * Opens the record's fold, which is the only place a "Download again" button lives. The fold's state
 * survives a reload in `sessionStorage`, so this has to read it rather than click blindly — clicking
 * an already-open fold closes it, and a closed list reports its rows' specified grid tracks rather than
 * the laid-out ones, which makes every measurement below silently meaningless.
 */
async function openDone() {
  // The fold's open state is restored by the page's own first render, so straight after a reload it can
  // still read as shut. Wait for that render rather than clicking on a hunch: clicking an already-open
  // fold closes it.
  await page.waitForSelector("#done-toggle");
  if (await page.prop("#done-body", "hidden")) await page.click("#done-toggle");
  await page.waitForVisible("#done-list .row");
  assert.equal(await page.prop("#done-list", "offsetParent") !== null, true, "the record's rows are laid out, or their grid tracks read as specified rather than used");
}

const columns = (style) => style.gridTemplateColumns.split(" ").map((track) => Math.round(parseFloat(track)));

test("the header and the rows are one grid, and the wide variant only widens the action column", { skip: NO_BROWSER }, async () => {
  await queue([card(0), card(1), card(2)]);
  const head = await page.styleOf("#list-head", ["gridTemplateColumns", "display"]);
  const row = await page.styleOf("#clips .row", ["gridTemplateColumns"]);
  assert.equal(head.display, "grid");
  assert.deepEqual(columns(row), columns(head), "a row's tracks are the header's, so the columns line up");
  assert.equal(columns(row).length, 6, "tick, thumbnail, title, size, state, action");

  // The narrow template is sized for the remove button alone. It's the title column that gives up the
  // room when the action column grows, which is the point: a fixed action column is what keeps Size and
  // State under their labels whatever a row puts there.
  const narrow = columns(row);
  // The record is where a word button always lives, so it doubles as the wide-variant case.
  await saveQueued();
  await page.reload();
  await openDone();
  const wideHead = await page.styleOf("#done-head", ["gridTemplateColumns"]);
  const wideRow = await page.styleOf("#done-list .row", ["gridTemplateColumns"]);
  assert.deepEqual(columns(wideRow), columns(wideHead), "…and the record's header agrees with its rows");
  const wide = columns(wideRow);
  assert.equal(wide.length, narrow.length, "the two templates differ in width, not in shape");
  assert.notEqual(wide.at(-1), narrow.at(-1), "the action column is the one that changes");
  for (const i of [0, 1, 3, 4]) {
    assert.equal(wide[i], narrow[i], `column ${i} is untouched by the wide variant`);
  }
  // The title is the only flexible track, so it absorbs exactly what the action column took.
  assert.equal(narrow[2] - wide[2], wide[5] - narrow[5], "the title gives back precisely what the action column takes");
});

test("Size and State read left, like the labels above them", { skip: NO_BROWSER }, async () => {
  await queue();
  // The guarantee is where the text lands, not which keyword the stylesheet used to get it there: the
  // label and the numbers under it have to start at the same end of the same column. They were
  // right-aligned against a left-aligned header, which left a column whose label and values started at
  // opposite ends.
  for (const [name, head, row] of [["Size", "#list-head > .cell-size", "#clips .row > .cell-size"], ["State", "#list-head > .cell-state", "#clips .row > .cell-state"]]) {
    const headX = await page.contentX(head);
    const rowX = await page.contentX(row);
    assert.ok(Math.abs(headX - rowX) <= 1, `the ${name} label's column starts at ${headX}px and its value's at ${rowX}px`);
  }
  // …and the badge is a pill, so it has to start at its cell's content edge rather than be centred in
  // the column: a centred pill sits at a different x on a row whose state word is shorter.
  const badge = await page.styleOf("#clips .row > .cell-state > .badge", ["display"]);
  const badgeCell = await page.contentX("#clips .row > .cell-state");
  assert.ok(Math.abs(badge.box.x - badgeCell) <= 1, `the badge starts at ${badge.box.x}px, its cell's content edge is ${badgeCell}px`);
  for (const selector of ["#list-head > .cell-size", "#list-head > .cell-state", "#clips .row > .cell-size"]) {
    assert.equal((await page.styleOf(selector, ["display"])).display, "flex", `${selector} is a flex container, or its alignment does nothing`);
  }
  // The header's own tick and action cells are centred and end-aligned, so the labels sit over the
  // controls they name rather than over the left edge of their column.
  const select = await page.styleOf("#list-head > .cell-select > .check", ["display"]);
  const headCell = await page.styleOf("#list-head > .cell-select", ["display"]);
  assert.ok(Math.abs(select.box.x + select.box.w / 2 - (headCell.box.x + headCell.box.w / 2)) <= 2, "the tick label is centred over the tick boxes");
  const headAction = await page.styleOf("#list-head > .cell-action", ["display"]);
  const rowActionCell = await page.styleOf("#clips .row > .cell-action", ["display"]);
  const remove = await page.styleOf("#clips .row-action", ["display"]);
  assert.ok(Math.abs(headAction.box.x + headAction.box.w - (rowActionCell.box.x + rowActionCell.box.w)) <= 1, "…and the action column's right edge is the same in both");
  assert.ok(Math.abs(headAction.box.x + headAction.box.w - (remove.box.x + remove.box.w)) <= 8, "…and the remove button sits at that edge, not floating in the middle of its column");
});

test("a row's remove button is round, always visible, and not dressed as a stop", { skip: NO_BROWSER }, async () => {
  await queue();
  const remove = await page.styleOf("#clips .row-action", ["borderRadius", "opacity", "visibility", "display", "width", "height"]);
  assert.equal(remove.borderRadius, "999px", "it's a circle");
  assert.equal(remove.opacity, "1", "…and not hidden behind the hover it used to need");
  assert.equal(remove.visibility, "visible");
  assert.ok(remove.box.w >= 24 && remove.box.h >= 24, "…and it has a box a pointer can find");

  // Hovering brightens the X and paints nothing else. A filled round chip behind the mark read as a
  // button-in-a-button, and the red that means "stop" was wrong for an action the clip survives.
  await page.forceState("#clips .row-action", ["hover"]);
  const hovered = await page.styleOf("#clips .row-action", ["color", "opacity", "backgroundColor", "borderTopColor", "borderLeftColor"]);
  await page.clearState("#clips .row-action");
  assert.equal(hovered.opacity, "1", "nothing is revealed by hover any more — the X is there before you reach it");
  assert.equal(hovered.backgroundColor, "rgba(0, 0, 0, 0)", "its hover paints no circle");
  assert.equal(hovered.borderTopColor, "rgba(0, 0, 0, 0)");
  assert.equal(hovered.borderLeftColor, "rgba(0, 0, 0, 0)");
  assert.doesNotMatch(hovered.color, /^rgb\(2(?:55|39)/, "…and it isn't the red that means stop");

  // Focus is visible on everything, from one rule. `:focus-visible` is deliberately unreachable by
  // synthetic keystrokes — whether a scripted Tab counts as visible focus depends on where focus came
  // from — so the state is forced rather than performed.
  await page.forceState("#clips .row-action", ["focus-visible"]);
  const focused = await page.styleOf("#clips .row-action", ["outlineWidth", "outlineStyle", "outlineColor", "outlineOffset"]);
  await page.clearState("#clips .row-action");
  assert.equal(focused.outlineStyle, "solid");
  assert.equal(focused.outlineWidth, "2px");
  assert.equal(focused.outlineOffset, "2px", "the ring is offset, so it doesn't eat the glyph");
  assert.notEqual(focused.outlineColor, "rgb(0, 0, 0)", "…and it's drawn in the accent, not in black");
});

test("a downloading row carries its own bar, pinned to the row rather than to the page", { skip: NO_BROWSER }, async () => {
  await queue();
  // The bar only shows on a row that's actually downloading, but its position is what's being pinned,
  // and a computed style answers for a hidden element too.
  const bar = await page.styleOf("#clips .row-progress", ["position", "left", "right", "bottom", "height", "pointerEvents"]);
  const row = await page.styleOf("#clips .row", ["position"]);
  assert.equal(bar.position, "absolute");
  assert.equal(row.position, "relative", "…and the row is the box it's absolute inside, not the viewport");
  assert.equal(bar.pointerEvents, "none", "a 4px strip across the bottom of a row must not swallow clicks");
  assert.ok(Number.parseInt(bar.height, 10) <= 8, "it's a rule, not a second row");
  // It runs the row's whole width. A bar that only reached part-way read as a partial row rather than
  // a whole one in progress. The strip is `display: none` until a row is actually downloading, so it's
  // un-hidden for the measurement — the geometry being checked is the rule's, not the flag's.
  const strip = await page.evaluate(`
    const progress = document.querySelector("#clips .row-progress");
    const row = progress.closest(".row");
    progress.hidden = false;
    const p = progress.getBoundingClientRect();
    progress.hidden = true;
    // left/right 0 resolve against the row's padding box, so the row's own 1px border is the
    // difference between that and the border box the rect reports.
    return { width: p.width, left: p.left, right: p.right, inner: row.clientWidth, innerLeft: row.getBoundingClientRect().left + parseFloat(getComputedStyle(row).borderLeftWidth), innerRight: row.getBoundingClientRect().right - parseFloat(getComputedStyle(row).borderRightWidth) };
  `);
  assert.ok(Math.abs(strip.width - strip.inner) <= 1, `the strip is ${strip.width}px across the row's ${strip.inner}px content box`);
  assert.ok(Math.abs(strip.left - strip.innerLeft) <= 1 && Math.abs(strip.right - strip.innerRight) <= 1, "…edge to edge");
});

test("the tick box is one control, and a disabled one says so", { skip: NO_BROWSER }, async () => {
  await queue();
  const header = await page.styleOf("#select-all", ["width", "height", "opacity", "cursor"]);
  const row = await page.styleOf("#clips .row .check", ["width", "height", "opacity", "cursor"]);
  for (const prop of ["width", "height", "opacity", "cursor"]) {
    assert.equal(header[prop], row[prop], `the header's box and a row's are the same control (${prop})`);
  }

  // An empty queue has nothing to select, so the box is disabled — and a disabled control that still
  // looks live and still shows a pointer cursor is the one thing that makes a user press it twice.
  await queue([]);
  // The box ships enabled and the page disables it on its first render, so this waits for the state
  // rather than for the node — otherwise it can read the markup's default. It can't wait for the box
  // to be visible: an empty queue hides the whole list head, so the disabled box is a rule about a
  // control that's put away, and the point of the check is that the rule exists and is right.
  await page.waitForSelector("#select-all[disabled]");
  const disabled = await page.styleOf("#select-all", ["opacity", "cursor"]);
  assert.equal(await page.prop("#select-all", "disabled"), true, "the header's box is disabled over an empty queue");
  assert.ok(Number(disabled.opacity) < 1, "…and it dims, like every other disabled box on the page");
  assert.equal(disabled.cursor, "not-allowed");
});

test("the progress bar spans the bar it sits in, and nothing in the queue sticks", { skip: NO_BROWSER }, async () => {
  await queue();
  const bar = await page.styleOf(".action-bar", ["display", "position", "zIndex", "gridTemplateColumns"]);
  assert.equal(bar.display, "grid");
  assert.equal(bar.position, "static", "the bar scrolls away with the page rather than pinning itself to the viewport");
  assert.equal(bar.zIndex, "auto", "…and so it needs no stacking level of its own");
  const progress = await page.styleOf("#progress", ["gridColumnStart", "gridColumnEnd"]);
  assert.equal(progress.gridColumnStart, "1");
  assert.equal(progress.gridColumnEnd, "-1", "the bar runs the full width under the buttons, not under one column");

  const sticky = await page.evaluate(`
    return [...document.getElementById("queue").querySelectorAll("*")]
      .filter((el) => getComputedStyle(el).position === "sticky")
      .map((el) => el.id || el.className);
  `);
  assert.deepEqual(sticky, [], "nothing inside the queue is pinned");
});

test("the finished card is a plain panel with its own dismiss button", { skip: NO_BROWSER }, async () => {
  await queue();
  await saveQueued();
  await page.reload();
  // `#finished` ships with `hidden` in the markup and the page lifts it on its first render, so reading
  // its style straight after a reload races the very thing the card is: a state the page works out.
  // Waiting for it to be laid out is also what makes `display: flex` below an assertion rather than a
  // description of the hidden variant.
  await page.waitForVisible("#finished");
  const card = await page.styleOf("#finished", ["position", "backgroundColor", "borderTopColor", "borderLeftColor", "display"]);
  assert.equal(card.position, "relative", "the card is the box its close button is pinned inside");
  assert.equal(card.display, "flex");
  const row = await page.styleOf("#done-list .row", ["backgroundColor"]);
  assert.equal(card.backgroundColor, row.backgroundColor, "the same surface as a row — a green card would be the loudest thing on the page for the one state that needs no action");
  // The first chip is the pressed "All" filter, so it wears the accent; the word button is the neutral
  // control to compare a border against.
  const again = await page.styleOf("#done-list .row-again", ["borderTopColor"]);
  assert.equal(card.borderTopColor, again.borderTopColor, "…and the same border as everything else that isn't reporting a problem");
  assert.equal(card.borderLeftColor, card.borderTopColor);
  for (const colour of [card.backgroundColor, card.borderTopColor]) {
    const [r, g, b] = colour.match(/\d+/g).map(Number);
    assert.equal(r, g, `${colour} is tinted, not neutral`);
    assert.equal(g, b, `${colour} is tinted, not neutral`);
  }
  const close = await page.styleOf("#finished-close", ["position", "width", "height"]);
  assert.equal(close.position, "absolute", "…and the one gesture for taking it off the screen is pinned to its corner");
  assert.equal(close.width, "32px");
});

test("the drawer floats above its backdrop, and above everything in the queue", { skip: NO_BROWSER }, async () => {
  await queue();
  const drawer = await page.styleOf("#settings-drawer", ["zIndex", "position"]);
  const backdrop = await page.styleOf("#drawer-backdrop", ["zIndex", "position"]);
  assert.equal(drawer.position, "fixed");
  assert.equal(backdrop.position, "fixed");
  assert.ok(Number(drawer.zIndex) > Number(backdrop.zIndex), "the drawer is above its own backdrop");
  assert.ok(Number(backdrop.zIndex) > 0, "…and the backdrop still floats over the page, so nothing shows through the dimming");
});

test("the drawer slides, and stays out of the tab order while it's shut", { skip: NO_BROWSER }, async () => {
  await queue();
  const shut = await page.styleOf("#settings-drawer", ["display", "visibility", "transform", "transitionProperty", "transitionDuration"]);
  // `hidden` has to keep the drawer out of the tab order and the accessibility tree, which is what
  // `visibility: hidden` does while still being transitionable — `display: none` would delete it before
  // a close animation got a frame.
  assert.equal(shut.display, "flex", "the hidden drawer is not `display: none`, or the slide out never starts");
  assert.equal(shut.visibility, "hidden");
  assert.match(shut.transform, /matrix\(1, 0, 0, 1, \d+/, "…and it rests off the right edge");
  for (const property of ["transform", "opacity", "visibility"]) {
    assert.ok(shut.transitionProperty.includes(property), `${property} transitions`);
  }
  assert.ok(shut.transitionDuration.split(", ").every((d) => Number.parseFloat(d) > 0), "…and none of them is instant");

  await page.click("#settings-button");
  await page.waitForSelector("#settings-drawer:not([hidden])");
  await new Promise((resolve) => setTimeout(resolve, 400), "the slide needs to land before the transform is read");
  const open = await page.styleOf("#settings-drawer", ["visibility", "transform", "width", "opacity"]);
  assert.equal(open.visibility, "visible");
  assert.doesNotMatch(open.transform, /matrix\(1, 0, 0, 1, [1-9]/, "open means parked at the edge, not off it");
  assert.equal(open.opacity, "1");
  assert.equal(open.width, "440px", "440px on desktop");
  const backdropStyle = await page.styleOf("#drawer-backdrop", ["visibility", "opacity", "backgroundColor"]);
  assert.equal(backdropStyle.visibility, "visible");
  // The dimming has to actually darken. A backdrop that's transparent still blocks the click but leaves
  // the queue looking live behind a modal, which is the thing that makes a user press through it.
  const [br, bg, bb, ba] = backdropStyle.backgroundColor.match(/[\d.]+/g).map(Number);
  assert.ok(ba > 0, `the backdrop is ${backdropStyle.backgroundColor}, which dims nothing`);
  assert.ok(br < 128 && bg < 128 && bb < 128, `the backdrop tints toward black, not ${backdropStyle.backgroundColor}`);
  assert.equal((await page.styleOf(".drawer-head", ["position", "top"])).position, "sticky", "its heading stays reachable while the list scrolls under it");

  await page.click("#drawer-close");
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal((await page.styleOf("#settings-drawer", ["visibility"])).visibility, "hidden", "closing puts it back out of the tab order");
});

test("a reduced-motion setting stops the slide", { skip: NO_BROWSER }, async () => {
  await page.emulateMedia({ "prefers-reduced-motion": "reduce" });
  await page.reload();
  await page.waitForSelector("body");
  const drawer = await page.styleOf("#settings-drawer", ["transitionDuration", "transitionProperty"]);
  const backdrop = await page.styleOf("#drawer-backdrop", ["transitionDuration", "transitionProperty"]);
  for (const [name, style] of [["drawer", drawer], ["backdrop", backdrop]]) {
    const instant = style.transitionProperty === "none" || style.transitionDuration.split(", ").every((d) => Number.parseFloat(d) === 0);
    assert.ok(instant, `${name} doesn't animate under prefers-reduced-motion`);
  }
  await page.emulateMedia({ "prefers-reduced-motion": "no-preference" });
});

test("the phone row keeps its thumbnail and its second line, and folds only size and state", { skip: NO_BROWSER }, async () => {
  await queue();
  const desktop = await page.styleOf("#clips .row-inline", ["display"]);
  assert.equal(desktop.display, "none", "the inline line is a phone thing, and hidden by a rule above the media query");
  await page.setViewport(PHONE.width, PHONE.height);

  const row = await page.styleOf("#clips .row", ["gridTemplateColumns"]);
  assert.equal(columns(row).length, 4, "four tracks below 640px, not six");
  for (const selector of ["#list-head .cell-size", "#list-head .cell-state", "#clips .row > .cell-size", "#clips .row > .cell-state"]) {
    assert.equal((await page.styleOf(selector, ["display"])).display, "none", `${selector} is folded away`);
  }
  // Read through `.row > .cell-thumb`, not `.cell-thumb`: `.row > .cell` (0,2,0) outranks a bare
  // `.cell-thumb` (0,1,0), so a phone rule written with the bare selector would look right in the
  // stylesheet and do nothing. The mutation test for this needs the child-combinator form too.
  const thumb = await page.styleOf("#clips .row > .cell-thumb", ["display", "width"]);
  assert.notEqual(thumb.display, "none", "the thumbnail survives: a phone row that's only a title gives nothing to tell two clips apart");
  // 4rem, not 56px: the 8px over the thumb's own width is the air between it and the title, the same
  // air the desktop's 84px column gives its 76px thumb. Cut to 56px the thumb overflows the cell and
  // the phone's thumb-to-title gap collapses to the title cell's padding alone.
  assert.equal(thumb.width, "64px");
  // The box inside it narrows too, so a phone row is shorter than a desktop one without losing the
  // thing that tells two clips from the same game apart.
  const thumbBox = await page.styleOf("#clips .thumb-box", ["width", "height"]);
  assert.equal(thumbBox.width, "56px");
  assert.equal(thumbBox.height, "32px");
  assert.equal((await page.styleOf("#clips .row-inline", ["display"])).display, "flex", "the badge and the size move onto the row's second line");
  assert.notEqual((await page.styleOf("#clips .row-sub", ["display"])).display, "none", "the game · uploader · date line is not hidden");

  // The wide action column is a desktop idea. Below 640px the last track is `auto`, so the class has to
  // be neutralised rather than left alone — it names more selectors than the phone rule and would win
  // the grid otherwise, giving a phone row six tracks for four cells.
  const phoneNarrow = columns(row);
  await page.setViewport(DESKTOP.width, DESKTOP.height);
  await saveQueued();
  await page.reload();
  await openDone();
  await page.setViewport(PHONE.width, PHONE.height);
  const wideRow = await page.styleOf("#done-list .row", ["gridTemplateColumns"]);
  const wideHead = await page.styleOf("#done-head", ["gridTemplateColumns"]);
  const narrowRow = row.gridTemplateColumns;
  assert.ok((await page.prop("#done-list", "className")).includes("actions-wide"), "the record's list is the wide variant");
  assert.equal(columns(wideRow).length, 4, "a wide-variant row on a phone has the phone's four tracks, not the desktop's six");
  // The point of neutralising the class: the last track stays `auto`, sized to the buttons in it,
  // rather than the desktop's fixed 10.5rem. Left alone, the wide rule would win the grid and give a
  // phone row six tracks for its four cells — the two hidden ones would take 176px out of a 309px row.
  assert.deepEqual(columns(wideRow).slice(0, 2), phoneNarrow.slice(0, 2), "the tick and thumbnail tracks are the phone's");
  assert.ok(columns(wideRow).at(-1) !== 168, "the action track is the phone's `auto`, not the desktop's fixed 10.5rem");
  const fits = await page.evaluate(`
    const cell = document.querySelector("#done-list .row > .cell-action");
    return { scroll: cell.scrollWidth, client: cell.clientWidth };
  `);
  assert.ok(fits.scroll <= fits.client + 1, `the row's buttons fit their column (${fits.scroll}px of ${fits.client}px)`);
  // `auto` resolves per grid, so the header's empty action cell and a row's buttons give different
  // used widths — that's inherent, and nothing visible depends on it. What has to line up is where the
  // columns *start*, which is what the fixed tracks before them decide.
  // The columns have to start in the same place, which is what the fixed tracks before them decide.
  // They land exactly together now: below 640px a row's text cell and the header's cells carry the same
  // left padding, so there is no drift to allow for.
  const titleX = await page.contentX("#done-head > .cell-title");
  const textX = await page.contentX("#done-list .row > .cell-text");
  assert.equal(titleX, textX, `the Title label starts at ${titleX}px and the titles at ${textX}px`);

  // The drawer is the whole screen below 640px. A 440px panel on a 390px window leaves a strip of the
  // queue visible beside a modal, and a border down one edge of it. Two rules hold it there — the
  // phone's `width: 100%` and the base `max-width: 100%` — and either alone is enough, so this only
  // fails when both are gone. That's the right outcome for a rendered test: it reports the visible
  // break, not the deletion of a belt.
  await page.click("#settings-button");
  await page.waitForSelector("#settings-drawer:not([hidden])");
  // The slide is still running when `hidden` flips, and a transform moves the rect without changing
  // the layout box.
  await new Promise((resolve) => setTimeout(resolve, 400));
  const phoneDrawer = await page.evaluate(`
    const rect = (el) => { const b = el.getBoundingClientRect(); return { left: Math.round(b.left), right: Math.round(b.right), top: Math.round(b.top), bottom: Math.round(b.bottom), width: Math.round(b.width) }; };
    return {
      drawer: rect(document.getElementById("settings-drawer")),
      backdrop: rect(document.getElementById("drawer-backdrop")),
      height: window.innerHeight,
      border: getComputedStyle(document.getElementById("settings-drawer")).borderLeftWidth,
    };
  `);
  // Both are fixed and both are meant to fill the screen, so they have to be the same box. The
  // reference is the backdrop rather than the window because `scrollbar-gutter: stable` reserves a
  // strip inside the fixed-element containing block, and both are measured inside it.
  assert.deepEqual(phoneDrawer.drawer, phoneDrawer.backdrop, "the drawer covers the screen exactly as its backdrop does — no strip of queue showing beside a modal");
  assert.equal(phoneDrawer.drawer.top, 0, "…top to bottom");
  assert.equal(phoneDrawer.drawer.bottom, phoneDrawer.height);
  assert.ok(phoneDrawer.drawer.width < 440, `the screen is ${phoneDrawer.drawer.width}px wide, so the desktop's 440px panel would overflow it`);
  assert.equal(phoneDrawer.border, "0px", "…with no seam down its edge");
  await page.click("#drawer-close");
  await page.setViewport(DESKTOP.width, DESKTOP.height);
});

test("the thumbnail-to-title gap is the same at desktop and phone widths", { skip: NO_BROWSER }, async () => {
  // The air between a row's thumbnail and its title is what makes the two read as separate. It comes
  // from the thumbnail column's slack over the thumb plus the title cell's left padding, and the phone
  // used to drop the slack (a 56px column for a 56px thumb) so its gap collapsed to the padding alone
  // — visibly tighter than desktop. Both widths now keep the same 8px of slack, so the gap matches.
  await queue();

  const gap = () =>
    page.evaluate(`
      const row = document.querySelector("#clips .row");
      const thumb = row.querySelector(".thumb-box").getBoundingClientRect();
      const title = row.querySelector(".row-title").getBoundingClientRect();
      return Math.round((title.left - thumb.right) * 10) / 10;
    `);

  await page.setViewport(DESKTOP.width, DESKTOP.height);
  await page.waitForSelector("#clips .row");
  const desktopGap = await gap();

  await page.setViewport(PHONE.width, PHONE.height);
  await page.waitForSelector("#clips .row");
  const phoneGap = await gap();

  await page.setViewport(DESKTOP.width, DESKTOP.height);
  assert.ok(desktopGap > 8, `desktop leaves real air between the thumb and the title (${desktopGap}px)`);
  assert.ok(Math.abs(desktopGap - phoneGap) <= 0.2, `the phone's gap (${phoneGap}px) matches desktop's (${desktopGap}px)`);
});

test("the phone bar stacks, and the heading line keeps its width", { skip: NO_BROWSER }, async () => {
  await queue([card(0), card(1), card(2)]);
  await page.setViewport(PHONE.width, PHONE.height);
  const bar = await page.styleOf(".action-bar", ["gridTemplateColumns"]);
  assert.equal(columns(bar).length, 1, "one column: two unbreakable button labels used to squeeze the heading to zero width");
  const head = await page.styleOf(".action-bar-head", ["display", "gridTemplateColumns"]);
  assert.equal(head.display, "grid");
  assert.ok(columns(head)[0] > 0, "the heading keeps a column of its own");
  const summary = await page.styleOf(".summary-line", ["gridColumnStart", "gridRowStart", "textAlign"]);
  assert.equal(summary.gridColumnStart, "2");
  assert.equal(summary.gridRowStart, "1", "the count rides the heading's line rather than taking one of its own");
  assert.equal(summary.textAlign, "right");
  const status = await page.styleOf(".status", ["gridColumnStart", "gridColumnEnd"]);
  assert.deepEqual([status.gridColumnStart, status.gridColumnEnd], ["1", "-1"]);
  const button = await page.styleOf(".action-bar-controls .btn", ["flexGrow", "whiteSpace"]);
  assert.equal(button.flexGrow, "1", "the primary action takes the row's width");
  assert.equal(button.whiteSpace, "nowrap", "…and a wrapped label doesn't double its height");
  const chips = await page.styleOf(".chips", ["flexWrap", "overflowX"]);
  assert.equal(chips.flexWrap, "wrap", "the chips wrap rather than scrolling sideways out of sight");
  assert.notEqual(chips.overflowX, "auto", "…and they don't scroll, which would hide the counts you hadn't reached");
  await page.setViewport(DESKTOP.width, DESKTOP.height);
});

test("the record's clear folds to a square on a phone, and the count drops its tail", { skip: NO_BROWSER }, async () => {
  await queue();
  await saveQueued();
  await page.reload();
  await openDone();
  const desktop = await page.styleOf("#clear-done-button", ["width"]);
  assert.ok(desktop.box.w > 60, `on desktop it carries its label (${desktop.box.w}px wide)`);
  assert.notEqual((await page.styleOf(".done-count-note", ["display"])).display, "none");

  await page.setViewport(PHONE.width, PHONE.height);
  const phone = await page.styleOf("#clear-done-button", ["width", "height"]);
  assert.equal(phone.box.w, 44, "a 44px square — its name is on the button, not in the label");
  assert.equal(phone.box.h, 44);
  assert.equal((await page.styleOf("#clear-done-button .button-label", ["display"])).display, "none");
  assert.equal((await page.styleOf(".done-count-note", ["display"])).display, "none", "the count loses its tail, which is what squeezed the heading row");
  assert.equal((await page.styleOf(".done-count-sep", ["display"])).display, "none", "…and the dot in front of it goes too");
  await page.setViewport(DESKTOP.width, DESKTOP.height);
});

test("the count's tail can't be dragged out with the number, and doesn't light up with the heading", { skip: NO_BROWSER }, async () => {
  await queue();
  await saveQueued();
  await page.reload();
  await openDone();
  const note = await page.styleOf(".done-count-note", ["userSelect"]);
  const count = await page.styleOf(".done-count", ["userSelect"]);
  assert.equal(note.userSelect, "none", "dragging across the count shouldn't take the caveat with it");
  assert.notEqual(count.userSelect, "none", "…but the count itself stays selectable");

  // Hovering the expander brightens the heading and the count. A caveat that brightens with them reads
  // as though the hover is offering something about it, so it's pinned to the dim colour.
  await page.forceState("#done-toggle", ["hover"]);
  const hovered = await page.styleOf(".done-count-note", ["color"]);
  const heading = await page.styleOf(".done-toggle-label", ["color"]);
  await page.clearState("#done-toggle");
  assert.notEqual(hovered.color, heading.color, `the heading brightens to ${heading.color} while the caveat stays ${hovered.color}`);
});

test("the page keeps a strip of background down both sides at every width", { skip: NO_BROWSER }, async () => {
  const desktop = await page.styleOf(".app", ["maxWidth", "paddingLeft", "paddingRight"]);
  assert.ok(Number.parseInt(desktop.maxWidth, 10) > 0, "the column is capped");
  assert.ok(Number.parseInt(desktop.paddingLeft, 10) >= 16, "…with a gutter that is padding, not a subtraction, so it survives every width");
  assert.equal(desktop.paddingLeft, desktop.paddingRight);
  await page.setViewport(PHONE.width, PHONE.height);
  const phone = await page.styleOf(".app", ["paddingLeft", "paddingTop"]);
  assert.ok(Number.parseInt(phone.paddingLeft, 10) < Number.parseInt(desktop.paddingLeft, 10), "the gutter narrows on a phone");
  await page.setViewport(DESKTOP.width, DESKTOP.height);
});

test("the masthead is one mark, the word, and a subtext that shrinks instead of pushing Settings off", { skip: NO_BROWSER }, async () => {
  // The header is the same in every state — first run, queue, mid-download — and only scales down on a
  // phone. What's easy to undo is the shrink: `.brand` needs `flex: 1 1 auto` *and* `min-width: 0`, and
  // without the latter the block is sized by its longest line, so a long subtext walks the Settings
  // button off the right edge and the page scrolls sideways. The markup is static, so no queue is needed.
  await page.setViewport(DESKTOP.width, DESKTOP.height);

  const desktop = {
    mark: await page.styleOf(".brand-mark", ["width", "height"]),
    h1: await page.styleOf(".masthead h1", ["fontSize", "fontWeight"]),
    sub: await page.styleOf(".brand-sub", ["display", "fontSize", "whiteSpace", "textOverflow"]),
    btn: await page.styleOf("#settings-button", ["height"]),
  };
  assert.equal(desktop.mark.box.w, 40, "the mark is 40px at desktop");
  assert.equal(desktop.mark.box.h, 40, "…and square, so it isn't squashed by the flex row");
  assert.equal(desktop.h1.fontSize, "22px");
  assert.equal(desktop.h1.fontWeight, "700");
  assert.equal(desktop.sub.display, "block", "the subtext is on screen, not hidden behind the wordmark");
  assert.equal(desktop.sub.fontSize, "13px");
  assert.equal(desktop.sub.whiteSpace, "nowrap", "it stays on one line…");
  assert.equal(desktop.sub.textOverflow, "ellipsis", "…by clipping, not by wrapping");
  assert.equal(desktop.btn.height, "44px", "Settings is a thumb's target at desktop too");

  // The subtext's own text, read from the page: it is the one place the wording lives.
  assert.equal(await page.evaluate(`return document.querySelector(".brand-sub").textContent`), "Medal.tv clip downloader");
  assert.equal(await page.evaluate(`return document.querySelectorAll("h1").length`), 1, "the wordmark is still the page's only h1");

  // A phone scales the mark and the word down but keeps the subtext.
  await page.setViewport(PHONE.width, PHONE.height);
  const phone = {
    mark: await page.styleOf(".brand-mark", ["width", "height"]),
    h1: await page.styleOf(".masthead h1", ["fontSize"]),
    sub: await page.styleOf(".brand-sub", ["display"]),
    btn: await page.styleOf("#settings-button", ["width", "height"]),
  };
  assert.equal(phone.mark.box.w, 36, "the mark scales to 36px on a phone");
  assert.equal(phone.mark.box.h, 36, "…still square");
  assert.equal(phone.h1.fontSize, "20px", "the word scales with it");
  assert.equal(phone.sub.display, "block", "the subtext survives the phone — it's what says what the page is for");
  assert.equal(phone.btn.box.w, 44, "Settings folds to a 44px square…");
  assert.equal(phone.btn.box.h, 44, "…which is still the tap target");

  // The narrowest phone in the design, where the subtext still fits: one line, Settings on screen, and
  // no sideways scroll.
  await page.setViewport(320, 800);
  const narrow = await page.evaluate(`{
    const sub = document.querySelector(".brand-sub");
    const btn = document.querySelector("#settings-button").getBoundingClientRect();
    return {
      lines: Math.round(sub.getBoundingClientRect().height / parseFloat(getComputedStyle(sub).lineHeight)),
      clipped: sub.scrollWidth > sub.clientWidth,
      btnRight: Math.round(btn.right),
      innerWidth: window.innerWidth,
      sideways: document.documentElement.scrollWidth > window.innerWidth,
    };
  }`);
  assert.equal(narrow.lines, 1, "the subtext is still one line at 320px");
  assert.ok(narrow.btnRight <= narrow.innerWidth, `Settings stays on screen (right edge ${narrow.btnRight} of ${narrow.innerWidth})`);
  assert.equal(narrow.sideways, false, "and nothing drags the page sideways");

  // Narrower than any device the design names, to prove the shrink is real rather than lucky: the
  // subtext is the thing that takes the clip, and Settings is still inside the window.
  await page.setViewport(260, 800);
  const squeezed = await page.evaluate(`{
    const sub = document.querySelector(".brand-sub");
    const mark = document.querySelector(".brand-mark").getBoundingClientRect();
    const btn = document.querySelector("#settings-button").getBoundingClientRect();
    return {
      lines: Math.round(sub.getBoundingClientRect().height / parseFloat(getComputedStyle(sub).lineHeight)),
      clipped: sub.scrollWidth > sub.clientWidth,
      markSquare: Math.round(mark.width) === Math.round(mark.height),
      btnRight: Math.round(btn.right),
      innerWidth: window.innerWidth,
      sideways: document.documentElement.scrollWidth > window.innerWidth,
    };
  }`);
  assert.equal(squeezed.lines, 1, "the subtext is still one line when there is no room for it");
  assert.equal(squeezed.clipped, true, "…because it was clipped, not because it happened to fit");
  assert.equal(squeezed.markSquare, true, "the mark is still square — it isn't the thing that gives way");
  assert.ok(squeezed.btnRight <= squeezed.innerWidth, `Settings stays on screen (right edge ${squeezed.btnRight} of ${squeezed.innerWidth})`);
  assert.equal(squeezed.sideways, false, "and nothing drags the page sideways");

  await page.setViewport(DESKTOP.width, DESKTOP.height);
});

test("the masthead's Settings button keeps its focus ring", { skip: NO_BROWSER }, async () => {
  // The header was rebuilt around a stacked brand block; the ring comes from the one page-wide rule, so
  // pinning it here says the new markup didn't take the button out from under it. Forced rather than
  // tabbed to, for the reason given in the row-action test above.
  await page.forceState("#settings-button", ["focus-visible"]);
  const focused = await page.styleOf("#settings-button", ["outlineWidth", "outlineStyle", "outlineColor", "outlineOffset"]);
  await page.clearState("#settings-button");
  assert.equal(focused.outlineStyle, "solid");
  assert.equal(focused.outlineWidth, "2px");
  assert.equal(focused.outlineOffset, "2px");
  assert.notEqual(focused.outlineColor, "rgb(0, 0, 0)", "drawn in the accent, so it reads against the dark page");

  // And it still opens the drawer.
  await page.click("#settings-button");
  await page.waitForSelector("#settings-drawer:not([hidden])");
  await page.click("#drawer-close");
});

test("the page is dark before its stylesheet arrives, and the scrollbar's space is reserved", { skip: NO_BROWSER }, async () => {
  const root = await page.styleOf(":root", ["colorScheme", "scrollbarGutter"]);
  assert.equal(root.colorScheme, "dark", "so a refresh doesn't flash a white canvas");
  assert.equal(root.scrollbarGutter, "stable", "…and the column doesn't narrow when the page grows tall enough to scroll");
});

test("the small controls are big enough for a thumb", { skip: NO_BROWSER }, async () => {
  // Sixteen clips is more than a page, so the pager and its number buttons are on the screen.
  await queue(Array.from({ length: 16 }, (_, i) => card(i)));
  await page.mobile(true);
  // `pointer: coarse` is what the touch block keys on, and it only turns on with a real touch device,
  // which is why this asks for one rather than for a narrow window.
  assert.equal(await page.evaluate("return matchMedia('(hover: none) and (pointer: coarse)').matches"), true);
  const targets = {
    ".chip": ["#chips .chip", "minHeight"],
    ".row-again": ["#clips .row-again", "minHeight"],
    ".pager-nav": ["#pager-prev", "minHeight"],
    ".pager-page": ["#pager-pages .pager-page", "minHeight"],
    "#clear-done-button": ["#clear-done-button", "minHeight"],
    "#settings-button": ["#settings-button", "minHeight"],
  };
  for (const [name, [selector, prop]] of Object.entries(targets)) {
    const style = await page.styleOf(selector, [prop]);
    assert.ok(style, `${selector} is on the page`);
    assert.ok(Number.parseInt(style[prop], 10) >= 36, `${name} is ${style[prop]} tall, and a thumb needs 36px`);
  }

  // The clear-filter X lives inside the search box, so it only exists once there's something to clear.
  await page.type("#filter", "clip");
  await page.waitForSelector("#filter-clear:not([hidden])");
  const clear = await page.styleOf("#filter-clear", ["width", "height"]);
  assert.ok(clear.box.w >= 36 && clear.box.h >= 36, `#filter-clear is ${clear.box.w}×${clear.box.h}`);
  await page.type("#filter", "");
  await page.click("#settings-button");
  await page.waitForSelector("#settings-drawer:not([hidden])");
  const move = await page.styleOf(".part-move", ["width", "height"]);
  assert.ok(Number.parseInt(move.width, 10) >= 36 && Number.parseInt(move.height, 10) >= 36, `.part-move is ${move.width} × ${move.height}`);
  await page.click("#drawer-close");
  await page.mobile(false);
});

test("a row's word button is a pill beside the round remove button, not a square inside it", { skip: NO_BROWSER }, async () => {
  // "Download again" is a word, so it sits beside the X rather than in it. Both are pills, and the gap
  // between them belongs to the X alone — the shared `.row-actions` gap separates the buttons from each
  // other, and the X read as crowded against the word.
  await queue();
  await saveQueued();
  await page.reload();
  await openDone();
  const again = await page.styleOf("#done-list .row:first-child .row-again", ["borderRadius", "display"]);
  const remove = await page.styleOf("#done-list .row:first-child .row-action", ["borderRadius", "marginLeft"]);
  assert.equal(again.borderRadius, "999px");
  assert.equal(remove.borderRadius, "999px");
  assert.ok(again.box.x < remove.box.x, "the word comes first");
  assert.ok(Math.abs(again.box.y + again.box.h / 2 - (remove.box.y + remove.box.h / 2)) <= 2, "…centred on the same line as the X, not stacked under it");
  assert.ok(Number.parseFloat(remove.marginLeft) > 0, "and the X carries the air between them");
});

test("the clip id the fake Medal serves is the one the page put in the queue", { skip: NO_BROWSER }, async () => {
  // Not a layout claim, but it's the guard that the fake in ./helpers/fake-medal.mjs still lines up
  // with the ids this file queues. If it drifts, every check above is silently looking at an empty page.
  await queue();
  const links = await page.evaluate(`return [...document.querySelectorAll("#clips .row")].map((row) => row.dataset.state)`);
  assert.deepEqual(links, ["queued", "queued"]);
  const served = await (await fetch(`${origin}/queue`)).json();
  assert.deepEqual(served.clips.map((clip) => clipIdOf(clip.link)), ["1aaaaaaaaaaaaa0", "1aaaaaaaaaaaaa1"]);
});

test("a done row repaints when its size changes without membership changing", { skip: NO_BROWSER }, async () => {
  await fetch(`${origin}/queue`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ op: "clearDone" }),
  });
  await queue([unprobed(0)]);
  await saveQueued();
  await page.reload();
  await openDone();

  const clipLink = link(0);
  const updated = await fetch(`${origin}/queue`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ op: "sizes", updates: [{ link: clipLink, size: 100, probed: true }] }),
  });
  assert.equal(updated.status, 200);
  await page.evaluate(`{
    const channel = new BroadcastChannel("badge.tabs");
    channel.postMessage({ type: "queue" });
    channel.close();
  }`);

  let size = "";
  for (let i = 0; i < 100; i += 1) {
    size = await page.evaluate(`return document.querySelector("#done-list .row .row-size")?.textContent || "";`);
    if (size === "100 B") break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(size, "100 B", "the row must repaint even though the done list still has one row");
});

test("the selection hint appears when a filter shows a different clip with the same count", { skip: NO_BROWSER }, async () => {
  await queue([card(0), card(1)]);
  const updated = await fetch(`${origin}/queue`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ op: "select", updates: [{ link: link(1), selected: false }] }),
  });
  assert.equal(updated.status, 200);
  await page.reload();
  await page.waitForSelector("#clips .row");
  await page.type("#filter", "Clip 1");

  const status = await page.evaluate(`return document.getElementById("status")?.textContent || "";`);
  assert.match(status, /Download will take the 1 ticked clips/, "the hidden selected clip must be named, even though the visible count is unchanged");
});

test("an open drawer locks the page behind it", { skip: NO_BROWSER }, async () => {
  // `settings-drawer.js` puts `drawer-open` on `<html>` when it opens and takes it off when it closes,
  // and its comment says why: the page behind is dimmed and unreachable, so scrolling it moves content
  // the user can neither see nor get back. The class is only half of that — a class does nothing until a
  // rule consumes it, and the scrolling lives on the document, not on the drawer.
  //
  // So this asks Chrome what the document actually computes while the real dialog is open, rather than
  // reading the stylesheet's text: a rule can be present and still not apply, and the class can be set
  // by the script and styled by nobody.
  await queue([card(0), card(1), card(2)]);
  const shut = await page.styleOf("html", ["overflowY"]);

  await page.click("#settings-button");
  await page.waitForVisible("#settings-drawer");
  // Contains, not equals: `<html>` carries other state of its own (`done-open` rides there too), and
  // this file's cases share one page, so the exact class list depends on which test ran last.
  const marked = async () => String(await page.prop("html", "className")).includes("drawer-open");
  assert.equal(await marked(), true, "the script did mark the document");
  const open = await page.styleOf("html", ["overflowY"]);
  assert.ok(
    open.overflowY === "hidden" || open.overflowY === "clip",
    `the document can't be scrolled with the drawer up, but computes overflow-y: ${open.overflowY}`,
  );

  // And the lock is the drawer's, not the page's: closing it has to hand the scroll back, or the only
  // way to read the queue again is a reload. `close()` flips `hidden` synchronously, so the click
  // resolving is already the signal — the slide out is a paint, not a state change.
  await page.click("#drawer-close");
  assert.equal(await page.prop("#settings-drawer", "hidden"), true);
  assert.equal(await marked(), false, "and the mark comes off with it");
  const closed = await page.styleOf("html", ["overflowY"]);
  assert.equal(closed.overflowY, shut.overflowY, "closing gives the page its scroll back");
});

test("a same-size done-list replacement rebuilds its rows", { skip: NO_BROWSER }, async () => {
  await queue([card(0)]);
  await saveQueued();
  await page.reload();
  await openDone();
  assert.equal(await page.evaluate(`return document.querySelector("#done-list .row-title").textContent`), "Clip 0");

  await page.evaluate(`
    const { state } = await import("/js/app/state.js");
    state.done = [{ ...state.done[0], link: "https://medal.tv/clips/replacement", title: "Replacement", savedAs: "replacement.mp4", doneId: "replacement" }];
    document.getElementById("filter").dispatchEvent(new Event("input", { bubbles: true }));
    return true;
  `);
  assert.equal(await page.evaluate(`return document.querySelector("#done-list .row-title").textContent`), "Replacement");
});

test("a refresh with a finished queue keeps the first-frame layout stable", { skip: NO_BROWSER }, async () => {
  await queue([card(0)]);
  await saveQueued();
  await page.addInitScript(`
    window.__layoutFrames = [];
    let previous = "";
    const sample = () => {
      if (!document.querySelector("#done-section")) {
        requestAnimationFrame(sample);
        return;
      }
      const box = (selector) => {
        const element = document.querySelector(selector);
        if (!element) return null;
        const rect = element.getBoundingClientRect();
        return [Math.round(rect.x), Math.round(rect.y), Math.round(rect.width), Math.round(rect.height), element.hidden];
      };
      const key = JSON.stringify([box("#empty"), box("#finished"), box("#action-bar")]);
      if (key !== previous) {
        previous = key;
        window.__layoutFrames.push(key);
      }
      requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
  `);
  await page.goto(`${origin}/`);
  await page.waitForSelector("#finished:not([hidden])");
  await new Promise((resolve) => setTimeout(resolve, 300));
  const frames = await page.evaluate("return window.__layoutFrames");
  assert.equal(frames.length, 1, `the first paint moved when JavaScript initialized: ${JSON.stringify(frames)}`);
});
