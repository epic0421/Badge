import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { PUBLIC_DIR, SHARED_DIR } from "../../src/config.js";

// The layout the page is now built to, and the things about it that are easy to undo.
//
// The page used to be a card grid with its controls pinned to the *bottom* edge. Both halves of that
// were wrong in ways a browser audit caught: a card grid shows about four clips per screenful, so a
// 500-clip queue was 125 scrolls; and a bar stuck to the bottom of a list that's taller than the
// viewport is only reachable when you've already scrolled to the end of the thing it controls.
//
// So: rows (twelve to a page), and one bar at the *top* of the queue section. The bar used to stick
// to the viewport while the list scrolled under it; it scrolls away with the page now, and the tests
// below say so. What's pinned down here is the parts of the layout a later edit can quietly break —
// the shared row template, the two independent pagers, the drawer's stacking levels, and the phone row.
//
// render.js can't be imported by `node --test` (it uses the `@shared/` import map and a real DOM), so
// its half is checked against the source, the way ./queue-sync.test.js checks main.js.

const RENDER = fs.readFileSync(path.join(PUBLIC_DIR, "js", "ui", "render.js"), "utf8");
const DRAWER = fs.readFileSync(path.join(PUBLIC_DIR, "js", "ui", "settings-drawer.js"), "utf8");
const FETCH_FLOW = fs.readFileSync(path.join(PUBLIC_DIR, "js", "app", "fetch-flow.js"), "utf8");
const INDEX = fs.readFileSync(path.join(PUBLIC_DIR, "index.html"), "utf8");
const QUEUE_CSS = fs.readFileSync(path.join(PUBLIC_DIR, "css", "queue.css"), "utf8");
const CONTROLS_CSS = fs.readFileSync(path.join(PUBLIC_DIR, "css", "controls.css"), "utf8");
const FILENAME_CSS = fs.readFileSync(path.join(PUBLIC_DIR, "css", "filename.css"), "utf8");
const RESPONSIVE_CSS = fs.readFileSync(path.join(PUBLIC_DIR, "css", "responsive.css"), "utf8");
const BASE_CSS = fs.readFileSync(path.join(PUBLIC_DIR, "css", "base.css"), "utf8");
const SHARED = fs.readFileSync(path.join(SHARED_DIR, "boot-state.js"), "utf8");

/** The z-index a selector is given in `css`, or null if it sets none. */
function zIndex(css, selector) {
  const block = new RegExp(`${selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*\\{([^}]*)\\}`).exec(css);
  if (!block) return null;
  const value = /z-index:\s*(\d+)/.exec(block[1]);
  return value ? Number(value[1]) : null;
}

/**
 * The `--columns` value the first rule whose selector matches `selectorRe` sets, or null. The row grid
 * is one custom property now, so the tests read the property rather than a literal
 * `grid-template-columns` declaration.
 */
function columnsOf(css, selectorRe) {
  const block = new RegExp(`${selectorRe.source}\\s*\\{([^}]*)\\}`, "s").exec(css);
  if (!block) return null;
  const value = /--columns:\s*([^;]+);/.exec(block[1]);
  return value ? value[1].trim() : null;
}

// ---- the action bar ----

test("the queue's controls live in one bar at the top of the section", () => {
  assert.match(INDEX, /<div id="action-bar" class="action-bar">/);
  // Everything the bar is meant to hold is inside it, not scattered back through the panel.
  const bar = INDEX.slice(INDEX.indexOf('<div id="action-bar"'), INDEX.indexOf('<div id="filters"'));
  for (const id of ["queue-heading", "summary", "status", "clear-queue-button", "download-button", "cancel-fetch-button", "progress", "progress-caption", "template-line"]) {
    assert.ok(bar.includes(`id="${id}"`), `#${id} belongs in the action bar`);
  }
  // "Select all" is the list header's, not the bar's: it labels a column.
  assert.doesNotMatch(bar, /id="select-all"/);
  // The old homes are gone rather than duplicated.
  assert.doesNotMatch(INDEX, /class="head-actions"|id="status-mirror"|id="cap-notice"/);
});

test("Clear queue is a button beside Download, not an item behind a menu", () => {
  // It used to hide under a three-dot "more" menu whose only item it was: two presses and a guess to
  // do the one queue-wide action besides the download itself.
  const controls = INDEX.slice(INDEX.indexOf('<div class="action-bar-controls">'), INDEX.indexOf('id="progress"'));
  assert.ok(
    controls.indexOf('id="clear-queue-button"') < controls.indexOf('id="download-button"'),
    "Clear queue sits to the left of the button that starts the work",
  );
  assert.match(INDEX, /<button id="clear-queue-button" class="btn ghost" type="button" disabled>/);
  // The menu it came out of is gone outright, rather than left empty beside the button.
  assert.doesNotMatch(INDEX, /id="more-button"|id="more-menu"|class="more-wrap"/);
  assert.doesNotMatch(RENDER, /setMenu|moreButton|moreMenu/, "and the renderer has no menu left to open");
});

test("the bar is written before the rows, and scrolls with the page", () => {
  const bar = INDEX.indexOf('id="action-bar"');
  const rows = INDEX.indexOf('id="clips"');
  const done = INDEX.indexOf('id="done-section"');
  assert.ok(bar < rows, "the bar precedes the rows, so the controls sit above the list they act on");
  assert.ok(bar < done, "…and precedes the record, so the queue's controls stay with the queue");

  // It used to stick: the bar lived in a page-coloured wrapper pinned to the top of the viewport, so
  // the list scrolled under it. The wrapper needed a stacking level, a radius to match the panel's
  // corners and a clip to apply it — and the drawer needed a level above *that*. None of it earns its
  // keep any more, so the wrapper is gone and nothing in the queue section sticks.
  assert.doesNotMatch(INDEX, /action-bar-wrap/);
  assert.doesNotMatch(QUEUE_CSS, /\.action-bar-wrap|position:\s*sticky/, "no sticky anything in the queue's stylesheet");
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
  assert.match(QUEUE_CSS, /\.action-bar \.progress \{[^}]*grid-column: 1 \/ -1;/s);
  assert.match(
    INDEX,
    /<div id="progress" class="progress" hidden>\s*<p id="progress-caption" class="progress-caption"><\/p>\s*<div class="progress-line">\s*<div class="progress-track">\s*<div id="progress-fill" class="progress-fill" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0">/,
  );
});

test("the progress bar says what it's measuring", () => {
  // The caption used to be dropped on the floor by setProgress, on the theory the status line above
  // would carry it. It didn't reliably: the status line is a running commentary, so a finished size
  // probe or a filter hint would leave a bare percentage over a queue the user no longer understood.
  assert.match(RENDER, /function setProgress\(fraction, caption = ""\) \{/);
  assert.match(RENDER, /elements\.progressCaption\.textContent = caption \?\? "";/);
  // Hiding the bar clears the caption with it, or the next job inherits the last one's sentence.
  const hide = RENDER.slice(RENDER.indexOf("function setProgress("), RENDER.indexOf("// ---- small DOM helpers ----"));
  assert.match(hide, /elements\.progressBar\.hidden = true;\s*elements\.progressCaption\.textContent = "";/);
  // The link phases are the ones that need it most: they can't use the status line, because a fetch
  // running behind them is already reporting its own count there.
  assert.match(FETCH_FLOW, /linkProgress\(total \? done \/ total : 0, `\$\{label\} \$\{done\} of \$\{total\} · running on the server, safe to close this tab`\)/);
  // The reading phase's caption doesn't restate the count on the line above it — it explains why a
  // sliding bar over a visibly filling queue isn't a stall.
  assert.match(FETCH_FLOW, /linkProgress\(0, "Medal's pages are still arriving[^"]*"\)/);
  assert.doesNotMatch(FETCH_FLOW, /linkProgress\(0\);|setProgress\("indeterminate"\);/, "…so the bar is never left with a bare sliding track");
});

test("the bar's buttons are the actions for the state the page is in", () => {
  // Idle → "Download N clips"; downloading → "Cancel download". One button that changes what it is,
  // rather than two buttons where one is always dead.
  assert.match(RENDER, /function setSaveButtonMode\(mode\) \{/);
  assert.match(RENDER, /elements\.downloadLabel\.textContent = "Cancel download";/);
  assert.match(RENDER, /elements\.downloadButton\.classList\.toggle\("danger", cancel\);/);
  // And it's built like the button it replaces: the same solid gradient and ink, only the hue swapped.
  // An outline or a flat surface reads as a different kind of control, not the same one pointed back.
  const danger = CONTROLS_CSS.slice(CONTROLS_CSS.indexOf(".btn.danger {"));
  assert.match(danger, /background: linear-gradient\(180deg, var\(--danger-strong\), var\(--danger\)\); color: var\(--danger-ink\); font-weight: 650;/);
  assert.match(danger, /:active:not\(:disabled\) \{ transform: translateY\(1px\); \}/);
  assert.doesNotMatch(CONTROLS_CSS, /danger-outline/, "…and there is no outline variant left to fall back to");
  // The count on the button is the count a press would take, so the two can't disagree.
  assert.match(RENDER, /elements\.downloadLabel\.textContent = downloadLabel\(state\.clips\);/);
  // ...and the size beside it is the size of those same clips, held back until every one of them has
  // been counted, so the button never promises a total that's about to grow. Both rules live in
  // shared/boot-state.js, which is also what the server runs to write the label into the first paint.
  assert.match(SHARED, /const chosenSize = chosen\.reduce\(\(sum, clip\) => sum \+ finalSize\(clip\), 0\);/);
  assert.match(SHARED, /const chosenCounting = chosen\.some\(stillCounting\);/);
  assert.match(SHARED, /const sizeClause = chosen\.length && !chosenCounting && chosenSize \? ` · \$\{formatBytes\(chosenSize\)\}` : "";/);
  // ...and it's written *below* the "a batch is running" return, not in `updateSummary` where it used
  // to sit. A batch calls `updateSummary` through the size probes landing under it, and that rewrote
  // "Cancel download" back to a Download label over a batch that was still running.
  const sync = RENDER.slice(RENDER.indexOf("function syncSelection()"), RENDER.indexOf("/** Shows the bar's main button"));
  assert.match(sync, /if \(saveMode === "cancel"\) return;[\s\S]*elements\.downloadLabel\.textContent =/);
  assert.doesNotMatch(RENDER.slice(RENDER.indexOf("function updateSummary()"), RENDER.indexOf("function renderChips(")), /downloadLabel/);
  // A fetch gets its own control, in the bar rather than beside the box, because the bar is where the
  // count the job is changing is shown.
  assert.match(RENDER, /function setFetchButtonMode\(mode\) \{\n\s*\/\/[^\n]*\n\s*fetchActive = mode === "cancel";/);
  // …and while it runs, Download leaves the bar rather than sitting there greyed. A disabled primary
  // button still reads as the bar's action and still can't be pressed, so a fetch left a dead button
  // beside a live "Cancel fetch". One rule drives it now (`syncDownloadVisibility`), keyed on the
  // wider `fetchActive` so Download stays out for the whole fetch — including the sizing tail, when
  // `fetching` has already gone false — and the rule that Cancel download is never hidden still has to
  // hold, because it's the only way to stop a batch.
  assert.match(
    RENDER,
    /function syncDownloadVisibility\(\) \{\n\s*if \(saveMode === "cancel"\) return;\n\s*elements\.downloadButton\.hidden = fetching \|\| fetchActive;/,
    "…and Cancel download is never hidden, because it's the only way to stop a batch",
  );
  // Both the fetch flag and the fetch's own control route the button through that one rule, so the two
  // flags can't disagree about who owns the bar.
  assert.match(RENDER, /function setFetching\(value\) \{[\s\S]*?syncDownloadVisibility\(\);/);
  // Handing the bar back after a batch goes through the same rule rather than `syncSelection` alone: a
  // batch can end while a fetch is still running, and the Cancel branch above un-hid the button.
  assert.match(
    RENDER,
    /function setSaveButtonMode\(mode\) \{[\s\S]*?syncDownloadVisibility\(\);\n\s*syncSelection\(\);/,
  );
  // Clear queue is locked by the same things that lock Download: a save owns the grid, and a fetch is
  // still writing into it. It's also disabled on an empty queue, where there's nothing to clear.
  assert.match(RENDER, /elements\.clearQueueButton\.disabled = busy \|\| fetching \|\| total === 0;/);
});

// ---- the rows ----

test("both lists share one row template, so their columns line up", () => {
  // The done list leaves the tick column empty rather than dropping it. Dropping a column would make
  // the two lists' rows sit at different x's, which reads as two unrelated tables.
  const shared = columnsOf(QUEUE_CSS, /\.list-head,\n\.row/);
  assert.ok(shared, "the header and the rows must share one grid template");
  // Every column but the title is a fixed width. The last one used to be `auto`, which sized it to
  // whatever a row put there — and a row carrying an extra button ("Ask again" on a clip Medal
  // refused, "Download again" on a done row) took that width out of the flexible title column and slid
  // its Size and State (and the badge in them) left of the header's. The headers' empty action cells
  // are the other half of the fix.
  assert.equal(shared, "2.5rem 84px minmax(0, 1fr) 5.5rem 7.5rem 3.5rem");
  assert.doesNotMatch(INDEX, /cell-action-spacer/, "…and the invisible spacers the `auto` column needed are gone");
  // …and one builder, because two copies of the markup is how a change lands on one list only.
  assert.match(RENDER, /function renderRow\(clip, mode\) \{/);
  assert.match(RENDER, /elements\.clipsList\.replaceChildren\(\.\.\.pageClips\.map\(\(clip\) => renderRow\(clip, "queue"\)\)\);/);
  assert.match(RENDER, /elements\.doneList\.replaceChildren\(\.\.\.pageClips\.map\(\(clip\) => renderRow\(clip, "done"\)\)\);/);
  assert.doesNotMatch(RENDER, /function createClipCard|function renderCard/, "the card grid is gone, not merely unused");
});

test("the action column is wide only for a list that's showing a word button", () => {
  // The narrow template is sized for the remove button alone, which is all a healthy row puts there,
  // and hands the rest back to the title — which is what pushes Size and State toward the right edge.
  // The wide one is sized for "Download again" beside the remove button.
  const wide = columnsOf(QUEUE_CSS, /\.list-head\.actions-wide,\n\.rows\.actions-wide \.row/);
  assert.ok(wide, "there is a wide variant of the row grid");
  const narrow = columnsOf(QUEUE_CSS, /\.list-head,\n\.row/).split(/\s+/);
  const wideCols = wide.split(/\s+/);
  assert.equal(narrow.length, wideCols.length, "the two templates differ only in width, not in shape");
  assert.notEqual(narrow.at(-1), wideCols.at(-1), "the action column is the one that changes");
  assert.deepEqual(narrow.slice(0, -1), wideCols.slice(0, -1), "every other column is untouched");

  // The class goes on the head and the whole list at once. Per row is what the `auto` column did by
  // accident, and it's the misalignment the fixed width exists to prevent.
  assert.match(RENDER, /function syncActionColumns\(\) \{[\s\S]*?syncActionColumn\(elements\.listHead, elements\.clipsList\);[\s\S]*?syncActionColumn\(elements\.doneHead, elements\.doneList\);/);
  assert.match(RENDER, /head\.classList\.toggle\("actions-wide", wide\);\n\s*list\.classList\.toggle\("actions-wide", wide\);/);
  // It runs after anything that can show or hide one of those buttons: a rebuild of either list, and a
  // repaint of a row already in the DOM.
  assert.match(RENDER, /elements\.clipsList\.replaceChildren\([\s\S]{0,120}syncActionColumns\(\);/);
  assert.match(RENDER, /elements\.doneList\.replaceChildren\([\s\S]{0,120}syncActionColumns\(\);/);
  assert.match(RENDER, /function repaintRows\(\) \{[\s\S]*?syncActionColumns\(\);/);
  assert.match(RENDER, /if \(entry\.row\.isConnected\) syncActionColumns\(\);/);
  // The word buttons are what it looks for, and all three ("Ask again", "Try again", "Download again")
  // carry `row-again`, so one selector covers them.
  assert.match(RENDER, /list\.querySelector\("\.row-again:not\(\[hidden\]\)"\)/);
});

test("there is no cards-versus-rows toggle anywhere", () => {
  assert.doesNotMatch(INDEX, /view-toggle|layout-toggle|data-view=/);
  assert.doesNotMatch(RENDER, /viewMode|setView|cardsOnly|rowsOnly/);
  assert.doesNotMatch(BASE_CSS + QUEUE_CSS, /\.clips\s*\{/, "the card grid's container is gone from the CSS too");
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

test("Size and State read left, like the columns before them", () => {
  // The header's cells are grid items in their own right, so they need the flex treatment the rows'
  // cells get — otherwise `justify-content` on them does nothing at all, which is how the old rule
  // survived while doing nothing.
  assert.match(QUEUE_CSS, /\.list-head > \.cell \{ display: flex;/);
  assert.match(QUEUE_CSS, /\.list-head > \.cell-size,\n\.list-head > \.cell-state \{ justify-content: flex-start; \}/);
  // ...and so do the numbers underneath them. They were right-aligned while the header was left, which
  // left a column whose label and values started at opposite ends.
  assert.match(QUEUE_CSS, /\.row > \.cell-size \{ justify-content: flex-start; \}/);
});

test("a row's remove button is always visible, round, and not dressed as a stop", () => {
  // The old card hid its remove button behind `:hover` with `opacity: 0`, which on a touchscreen left
  // an invisible square that was still tappable and still in the tab order.
  // It's a small round button now. Hovering only brightens the X — no filled chip behind it, since a
  // round surface around the mark read as a circle drawn around a glyph meant to sit in the row.
  assert.match(QUEUE_CSS, /\.row-action \{[^}]*border-radius: 999px;[^}]*\}/s);
  const rowActionHover = /\.row-action:hover[^{]*\{[^}]*\}/.exec(QUEUE_CSS)[0];
  assert.doesNotMatch(rowActionHover, /danger/, "…and its hover isn't red");
  assert.doesNotMatch(rowActionHover, /background|border-color/, "…and its hover paints no circle");
  assert.doesNotMatch(QUEUE_CSS, /\.row-action[^{]*\{[^}]*opacity:\s*0;/s);
  assert.doesNotMatch(QUEUE_CSS, /:hover \.row-action/, "nothing is revealed by hover any more");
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
  assert.match(QUEUE_CSS, /\.row-progress\s*\{[^}]*position:\s*absolute;/s);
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

test("the failure copy maps the messages the CDN writer actually throws", () => {
  // `render.js` can't be imported (it uses the `@shared/` import map and a real DOM), but the
  // `FAILURE_COPY` table is pure regex-and-string, so it can be lifted out of the source and run
  // against the exact sentences `src/cdn/stream.js` and `src/cdn/client.js` throw. This is the guard
  // that a new server message doesn't quietly fall through to a raw log line — or, worse, get
  // relabelled by an over-broad rule (a 403 "expired signature" is not a login problem).
  const body = /const FAILURE_COPY = \[([\s\S]*?)\];/.exec(RENDER);
  assert.ok(body, "FAILURE_COPY should be a single array literal in render.js");
  const table = new Function(`return [${body[1]}]`)();
  const sentence = (message) => {
    const text = String(message ?? "").trim();
    if (!text) return "";
    for (const { test, text: copy } of table) if (test.test(text)) return copy;
    return text;
  };

  // The signed-link sentences the single-stream writer produces. Both are a stale/absent link, and
  // neither is a login problem — the 403 one in particular must not be caught by the auth rule.
  assert.equal(sentence("The signed link for this clip has expired or was refused (CDN responded 403)."), "Link expired. Retry later.");
  assert.equal(sentence("This clip is no longer on Medal's CDN (CDN responded 404)."), "Link expired. Retry later.");
  // A bare 401/403 with no expiry wording still reads as an auth problem.
  assert.equal(sentence("CDN responded 401."), "Needs a Medal login.");
  // A truncated body and a mis-answered range both mean "it didn't finish, ask again".
  assert.equal(sentence("CDN sent 100 of 200 bytes for this clip"), "The download stopped part way through. Retry.");
  assert.equal(sentence("Medal's CDN answered the byte range wrongly: the CDN stopped honouring Range at piece 3"), "The download stopped part way through. Retry.");
  // A stalled stream is a network problem.
  assert.equal(sentence("CDN stalled"), "Network timeout. Retry.");
  // Something unrecognised is passed through untouched.
  assert.equal(sentence("a wholly new CDN complaint"), "a wholly new CDN complaint");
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
  assert.match(RENDER, /function renderPager\(nav, info, prev, next, pages, shown, total, current\) \{\n\s*const show = total > PAGE_SIZE;\n\s*nav\.hidden = !show;/);
  // The page you're on leads, because it's the fact you act on; the range is the fact you check it
  // against, and you can see it by looking at the rows.
  assert.match(RENDER, /info\.textContent = `Page \$\{current \+ 1\} of \$\{pageCount\.toLocaleString\("en-US"\)} · showing \$\{from \+ 1\}\\u2013\$\{from \+ shown\} of \$\{total\.toLocaleString\("en-US"\)\}`;/);
  assert.match(RENDER, /prev\.disabled = current === 0;\n\s*next\.disabled = current >= pageCount - 1;/);
  assert.match(INDEX, /<nav id="done-pager" class="pager" aria-label="Done list pages" hidden>/);
});

test("the pagers offer the page numbers, not just Prev and Next", () => {
  // 14 presses of Next to reach page 13 of a 167-clip queue is the reason these exist.
  assert.match(INDEX, /<div id="pager-pages" class="pager-pages" role="group" aria-label="Go to page"><\/div>/);
  assert.match(INDEX, /<div id="done-pager-pages" class="pager-pages" role="group" aria-label="Go to page"><\/div>/);
  assert.match(RENDER, /const pageCount = Math\.ceil\(total \/ PAGE_SIZE\);/);
  // The page you're on is painted, not offered.
  assert.match(RENDER, /if \(index === current\) button\.setAttribute\("aria-current", "page"\);\n\s*else button\.onclick = \(\) => onPageChosen\(pages, index\);/);
  // Both pagers are drawn by the same function, so a click has to be matched back to its own counter.
  assert.match(RENDER, /function onPageChosen\(pages, index\) \{\n\s*if \(pages === elements\.pagerPages\) applyPage\(index\);\n\s*else applyDonePage\(index\);\n\s*\}/);
});

test("the page numbers fold, and never fold the front of the run", () => {
  const fn = /function pageSlots\(current, pageCount\) \{[\s\S]*?\n  \}/.exec(RENDER)[0];
  // eslint-disable-next-line no-new-func -- the extracted helper is pure, so it can be evaluated here
  const pageSlots = new Function(`${fn}; return pageSlots;`)();
  assert.deepEqual(pageSlots(0, 14), [0, 1, 2, null, 13], "page 1 never opens with an ellipsis — the run always starts at 1");
  assert.deepEqual(pageSlots(6, 14), [0, null, 4, 5, 6, 7, 8, null, 13]);
  // A gap of exactly one page is worth more as the page than as a fold.
  assert.deepEqual(pageSlots(3, 7), [0, 1, 2, 3, 4, 5, 6], "a short queue is just the numbers");
  assert.deepEqual(pageSlots(0, 1), [0]);
  // The current page's neighbours are always there, so you can always step one way by hand.
  assert.ok(pageSlots(40, 84).includes(41) && pageSlots(40, 84).includes(39));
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

test("a clip the batch is fetching leads the queue", () => {
  // The byte count is the thing a user goes looking for during a save, and in a long queue it sat on
  // whatever page the clip's position happened to fall on. So the visible list is partitioned, not
  // sorted: downloading first, everything else in the order the queue already had.
  assert.match(
    RENDER,
    /function visibleClips\(\) \{[\s\S]*?const fetching = shown\.filter\(\(clip\) => clipState\(clip\) === "downloading"\);[\s\S]*?return fetching\.concat\(shown\.filter\(\(clip\) => clipState\(clip\) !== "downloading"\)\);/,
  );
  // A snapshot that only moves a byte counter repaints in place; only one that changes *which* clips
  // are in flight pays for the rebuild that puts them in the new order. The pattern skips comment
  // lines so it says something about the code rather than about its prose.
  assert.match(
    RENDER,
    /const key = \[\.\.\.activeTasks\.keys\(\)\]\.sort\(\(a, b\) => a - b\)\.join\(","\);[\s\S]*?if \(key !== downloadingKey\) \{\n\s*downloadingKey = key;\n\s*(?:(?:\/\/[^\n]*|\/\*[\s\S]*?\*\/)\s*)*render\(\);\n\s*\} else \{\n\s*repaintRows\(\);\n\s*renderChips\(stateCounts\(\)\);\n\s*\}/,
  );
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
  assert.match(fs.readFileSync(path.join(PUBLIC_DIR, "js", "app", "queue.js"), "utf8"), /const removeClips = \(clips\) => \{[\s\S]*send\(\{ op: "remove", links, doneIds \}\);/);
  assert.match(fs.readFileSync(path.join(PUBLIC_DIR, "js", "main.js"), "utf8"), /grid\.removeClips\(failed\);/);
});

test("the finished card is a state, not a celebration", () => {
  assert.match(INDEX, /<div id="finished" class="finished" hidden>/);
  // Same surface as every other panel — a green success card would be the loudest thing on the page
  // for the one state that needs no action.
  const block = /\.finished \{([^}]*)\}/.exec(QUEUE_CSS)[1];
  // A neutral surface and a neutral border — the same pair every other panel and row is drawn with.
  assert.match(block, /background:\s*var\(--surface-2\);/);
  assert.match(block, /border:\s*1px solid var\(--border-strong\);/);
  assert.doesNotMatch(block, /accent|danger|--warn/, "a tinted card would be the loudest thing on the page");
  // "Nothing left to do" means nothing *ticked*, not an empty queue.
  assert.match(RENDER, /function finishedIsVisible\(\) \{[\s\S]*?return state\.done\.length > 0 && chosen\.length === 0;/);
  // The empty-queue panel stands down when the card is up. "Done this session" outlives the queue, so
  // clearing it used to stack two panels that both said "nothing queued".
  assert.match(RENDER, /elements\.emptyState\.hidden = filtered \? false : total > 0 \|\| finishedIsVisible\(\);/);
  // Only the numbers the page actually has.
  assert.match(RENDER, /if \(failed\.length\) parts\.push\(`\$\{failed\.length\} failed`\);/);
  assert.match(RENDER, /if \(size\) parts\.push\(`\$\{formatBytes\(size\)\} in total`\);/);
});

test("the finished card is dismissed, not answered with a queue-clearing button", () => {
  // The card used to offer "Start a new queue", which cleared the queue — a button that throws away
  // clips the user may still want, sitting on a card that only reports what happened.
  assert.doesNotMatch(INDEX, /id="finished-new"/);
  assert.doesNotMatch(RENDER + fs.readFileSync(path.join(PUBLIC_DIR, "js", "main.js"), "utf8"), /startNewQueue/, "…and the handler that cleared the queue is gone");
  // It wears the same round X as a row's remove button and is pinned to the card's corner rather than
  // parked in the button row, so the one gesture for "take this off the screen" looks the same here as
  // it does on every row.
  assert.match(INDEX, /<button id="finished-close" class="btn-plain row-action" type="button" aria-label="Dismiss">/);
  assert.match(QUEUE_CSS, /\.finished \{[^}]*position: relative;[^}]*\}/);
  assert.match(QUEUE_CSS, /#finished-close \{[^}]*position: absolute;[^}]*\}/);

  // Dismissing is a hide, not a dismissal forever: the card is a state, so it comes back the next time
  // the state is worth showing.
  assert.match(RENDER, /let finishedDismissed = readFinishedDismissed\(\);/);
  assert.match(
    RENDER,
    /function renderFinished\(\) \{[\s\S]*?if \(!show\) \{[\s\S]*?if \(finishedDismissed\) \{\n\s*finishedDismissed = false;\n\s*writeFinishedDismissed\(false\);[\s\S]*?elements\.finished\.hidden = !show \|\| finishedDismissed;/,
  );
  assert.match(RENDER, /elements\.finishedClose\.onclick = dismissFinished;/);
  // The dismissal survives a reload: it's read from and written to `sessionStorage`, so a refresh of
  // the same tab doesn't re-show a card the user already closed.
  assert.match(RENDER, /const FINISHED_DISMISSED_KEY = "medal\.finishedDismissed";/);
  assert.match(RENDER, /function dismissFinished\(\) \{\n\s*finishedDismissed = true;\n\s*writeFinishedDismissed\(true\);/);
});

// ---- clearing the done list ----

test("the done list has its own clear, on the section's heading rather than on the bar", () => {
  // The record can hold thousands of clips and the card cap counts both lists, so a record that only
  // shrinks one row at a time eventually refuses every add. The cure belongs with the list it empties,
  // not in the strip beside the button that starts a download.
  // The same button as every other one on the page — same size, same colours, same press. A control
  // that governs one list still shouldn't look like a different kind of thing. It carries the
  // `icon-label` treatment so it can fold to a square on a phone (see responsive.css), and its name
  // is on the button itself, so the label can go without the control going unnamed.
  assert.match(INDEX, /<button id="clear-done-button" class="btn ghost icon-label" type="button" aria-label="Clear done list" hidden>/);
  // It sits on the heading row, beside the expander and above the collapsible body — so it's outside
  // `done-body` and the renderer has to hide it by hand while the section is collapsed.
  const bar = INDEX.slice(INDEX.indexOf('<div class="done-bar">'), INDEX.indexOf('<div id="done-body"'));
  assert.ok(bar.includes('id="done-toggle"') && bar.includes('id="clear-done-button"'), "the expander and the clear share the heading row");
  // The action bar is not where it went.
  const actionBar = INDEX.slice(INDEX.indexOf('<div class="action-bar-controls">'), INDEX.indexOf('id="progress"'));
  assert.doesNotMatch(actionBar, /clear-done-button/);
});

test("the clear acts on the first press, with no confirm in front of it", () => {
  // Nothing it can undo is hard to get back: the files stay on disk and re-pasting the profile
  // re-queues the clips. So the press goes straight to the page's handler instead of opening a
  // question, and there's no confirm markup or state anywhere near it.
  assert.match(RENDER, /elements\.clearDoneButton\.onclick = \(\) => \{[\s\S]*?void clearDoneAsked\(\);/);
  assert.doesNotMatch(INDEX, /clear-done-confirm|done-confirm/);
  assert.doesNotMatch(RENDER, /clearDoneConfirm|showClearDoneConfirm|cancelClearDone|clearDoneQuestion/);
  assert.doesNotMatch(QUEUE_CSS, /\.done-confirm/);
  // The button is taken out while the write is in flight, so a second press can't ask twice, and it
  // comes back through `clearDoneSettled` rather than by being un-hidden.
  assert.match(RENDER, /elements\.clearDoneButton\.onclick = \(\) => \{[\s\S]*?elements\.clearDoneButton\.disabled = true;\n\s*void clearDoneAsked\(\);/);
  assert.match(RENDER, /function clearDoneSettled\(focus\) \{[\s\S]*?elements\.clearDoneButton\.disabled = busy;/);
});

test("the clear empties the record and never touches the queue", () => {
  // The whole point of the op: the card cap counts both lists, so a record that only shrinks one row
  // at a time eventually refuses every add. The queue is a different list and a different button.
  assert.match(fs.readFileSync(path.join(PUBLIC_DIR, "js", "main.js"), "utf8"), /onClearDone\(async \(\) => \{[\s\S]*?await grid\.clearDone\(\);/);
  assert.match(fs.readFileSync(path.join(PUBLIC_DIR, "js", "app", "queue.js"), "utf8"), /async function clearDone\(\) \{[\s\S]*?send\(\{ op: "clearDone" \}\);/);
  // The status line says the files are still there, because that's the fear the button answers.
  assert.match(fs.readFileSync(path.join(PUBLIC_DIR, "js", "main.js"), "utf8"), /The files are still on disk\.`/);
});

test("the clear is disabled while a save owns the grid, and hidden while the record is closed or empty", () => {
  // A batch is moving clips into the record as it goes; emptying it underneath would drop the ones
  // already written, and the write scheduler refuses the op anyway. The button says so rather than
  // pressing to nothing.
  assert.match(RENDER, /elements\.clearDoneButton\.disabled = busy;/);
  // It sits on the heading, outside the collapsible body, so nothing else puts it away — and offering
  // to empty a list the user can't see is worse than not offering. Now that the panel stays on the
  // page with an empty record, an empty one gets the same treatment: there's nothing there to clear.
  assert.match(RENDER, /elements\.clearDoneButton\.hidden = !doneOpen \|\| total === 0;/);
});

// ---- the settings drawer ----

test("the drawer sits above its backdrop, and above everything in the queue", () => {
  const backdrop = zIndex(FILENAME_CSS, ".drawer-backdrop");
  const drawer = zIndex(FILENAME_CSS, ".drawer");
  assert.ok(drawer > backdrop, "the drawer is above its own backdrop");
  // The queue's bar used to have a stacking level of its own (it stuck to the viewport, so rows had
  // to pass under it); the drawer had to be raised above that. The bar scrolls now and sets none.
  assert.equal(zIndex(QUEUE_CSS, ".action-bar"), null, "the bar takes no stacking level");
  assert.ok(backdrop !== null && backdrop > 0, "the backdrop still floats over the page");
});

test("the drawer slides in and out without the dialog logic changing", () => {
  // The animation is CSS's, not the dialog's: `settings-drawer.js` still opens and closes by flipping
  // `hidden`, which is what keeps the drawer out of the tab order and the accessibility tree while
  // it's shut. Trading `hidden` for a class to make the transition easier would quietly undo that.
  assert.match(FILENAME_CSS, /\.drawer \{[^}]*transform: translateX\(100%\);[^}]*visibility: hidden;/s);
  assert.match(FILENAME_CSS, /\.drawer:not\(\[hidden\]\) \{ transform: translateX\(0\); opacity: 1; visibility: visible; \}/);
  // What buys the slide *out* is that hidden means `visibility: hidden`, not `display: none`: a
  // `display: none` element is gone before a transition can start, and `base.css`'s
  // `[hidden] { display: none !important }` would delete the drawer on the frame `hidden` lands.
  // `visibility` is transitionable and is held at `visible` for the whole visible→hidden transition.
  assert.match(FILENAME_CSS, /\.drawer\[hidden\] \{ display: flex !important; \}/);
  assert.match(FILENAME_CSS, /\.drawer-backdrop\[hidden\] \{ display: block !important; \}/);
  assert.match(FILENAME_CSS, /\.drawer \{[^}]*transition:\n\s*transform [^;]*,\n\s*opacity [^;]*,\n\s*visibility [^;]*;/s);
  assert.doesNotMatch(FILENAME_CSS, /allow-discrete/, "the close no longer depends on `transition-behavior: allow-discrete`");
  // `@starting-style` stays as belt-and-braces for the way *in*, though the hidden drawer's own
  // computed `translateX(100%)` is already the "before" value.
  assert.match(FILENAME_CSS, /@starting-style \{\s*\.drawer:not\(\[hidden\]\) \{ transform: translateX\(100%\); opacity: 0; \}/);
  assert.match(FILENAME_CSS, /@starting-style \{\s*\.drawer-backdrop:not\(\[hidden\]\) \{ opacity: 0; \}/);
  // A slide is motion, and motion is the thing `prefers-reduced-motion` exists to stop.
  const reduced = FILENAME_CSS.slice(FILENAME_CSS.indexOf("@media (prefers-reduced-motion: reduce)"));
  assert.match(reduced, /\.drawer,\s*\.drawer-backdrop \{ transition: none; \}/);
});

test("the drawer behaves like a dialog rather than a fixed div", () => {
  assert.match(INDEX, /<div id="settings-drawer" class="drawer" role="dialog" aria-modal="true" aria-labelledby="drawer-title" hidden>/);
  assert.match(INDEX, /<button id="drawer-close" class="btn-plain icon-button" type="button" aria-label="Close settings"/);
  // Focus in, focus back out, Escape closes, Tab can't walk out, page can't scroll.
  assert.match(DRAWER, /lastFocus = opener \?\? document\.activeElement;/);
  assert.match(DRAWER, /\(focusables\(\)\[0\] \?\? closeButton\)\.focus\(\);/);
  assert.match(DRAWER, /if \(lastFocus\?\.isConnected\) lastFocus\.focus\(\);/);
  assert.match(DRAWER, /if \(event\.key === "Escape"\) \{\n\s*event\.preventDefault\(\);\n\s*close\(\);/);
  assert.match(DRAWER, /if \(event\.key !== "Tab"\) return;/);
  assert.match(DRAWER, /documentElement\.classList\.add\("drawer-open"\);/);
  assert.match(DRAWER, /documentElement\.classList\.remove\("drawer-open"\);/);
  assert.match(DRAWER, /backdrop\.onclick = close;/);
  // The bar's "Change in Settings" opens the same dialog the masthead's button does.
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

test("the phone row keeps its thumbnail and sub line, and folds only size and state", () => {
  const phone = RESPONSIVE_CSS.slice(RESPONSIVE_CSS.indexOf("@media (max-width: 640px)"));
  // The thumbnail column survives, narrowed: a phone row that's nothing but a title gives you nothing
  // to tell two clips from the same game apart.
  assert.equal(columnsOf(phone, /\.list-head,\n\s*\.row/), "2.5rem 3.5rem minmax(0, 1fr) auto");
  // The wide action column is a desktop idea. Below 640px the last column is `auto` and the size and
  // state cells are hidden, so the class has to be neutralised rather than left alone — it names more
  // selectors than the rule above and would win the grid otherwise, giving a phone row six columns for
  // four cells.
  assert.equal(columnsOf(phone, /\.list-head\.actions-wide,\n\s*\.rows\.actions-wide \.row/), "2.5rem 3.5rem minmax(0, 1fr) auto");
  assert.match(phone, /\.thumb-box \{ width: 56px; height: 32px; \}/);
  const hidden = /\.list-head \.cell-size,\n\s*\.list-head \.cell-state,\n\s*\.row > \.cell-size,\n\s*\.row > \.cell-state \{ display: none; \}/.exec(phone);
  assert.ok(hidden, "the size and state columns are dropped below 640px — in both lists");
  assert.doesNotMatch(phone, /\.cell-thumb[^,{]*\{[^}]*display: none/, "the thumbnail column is not hidden on a phone");
  assert.doesNotMatch(phone, /\.row-sub \{ display: none; \}/, "the game · uploader · date line is not hidden on a phone");
  assert.match(phone, /\.row-inline \{ display: flex; \}/);
  // The inline line only exists below 640px, and is hidden by an explicit rule *above* the media query
  // rather than by never being painted. Both rules are `.row-inline`, so the later one wins: declared
  // after the media query, the base `display: none` switched the phone's second line off again and the
  // badge and the size vanished.
  const base = RESPONSIVE_CSS.indexOf(".row-inline { display: none;");
  const query = RESPONSIVE_CSS.indexOf("@media (max-width: 640px)");
  assert.ok(base !== -1, "there is a base rule hiding the inline line");
  assert.ok(base < query, "the base rule must come before the media query that switches it on");
  assert.match(RESPONSIVE_CSS, /\.row-inline \{ display: none; align-items: center; gap: 0\.5rem; \}/);
  assert.doesNotMatch(RESPONSIVE_CSS, /@media \(min-width: 641px\)/, "one breakpoint, not a mirrored pair that can drift");
});

test("the phone's inline size gets the same text as the Size column", () => {
  // The phone row has no Size column, so the inline copy is the only size a phone user sees. It was
  // given the finished number and nothing else, so a clip whose size was still being worked out showed
  // a blank where the column showed "calculating" — and the number appeared to never arrive.
  assert.match(RENDER, /const sizeText = size \|\| \(counting \? "calculating" : ""\);\n\s*entry\.sizeEl\.textContent = sizeText;/);
  assert.match(RENDER, /entry\.inlineSize\.textContent = sizeText;\n\s*entry\.inlineSize\.classList\.toggle\("calculating", counting && !size\);/);
});

test("the phone bar stacks, and the heading line keeps its width", () => {
  const phone = RESPONSIVE_CSS.slice(RESPONSIVE_CSS.indexOf("@media (max-width: 640px)"));
  // `1fr auto` is what collapsed the heading: two unbreakable button labels are wider than the panel,
  // so the auto column took everything and the 1fr column — the heading and the summary — got zero.
  assert.match(phone, /\.action-bar \{ grid-template-columns: minmax\(0, 1fr\); \}/);
  assert.doesNotMatch(phone, /\.action-bar \{ grid-template-columns: 1fr auto; \}/);
  // The count moves onto the heading's line rather than keeping a line of its own.
  assert.match(phone, /\.action-bar-head \{\n\s*display: grid;\n\s*grid-template-columns: minmax\(0, 1fr\) auto;/s);
  assert.match(phone, /\.summary-line \{ grid-column: 2; grid-row: 1; margin: 0; text-align: right; \}/);
  assert.match(phone, /\.status \{ grid-column: 1 \/ -1; \}/);
});

test("the record's clear folds to a square on a phone, and the count drops its tail", () => {
  // Beside the heading, a 152px "Clear done list" left too little room for the count: it wrapped to
  // three lines and the heading row grew past 140px tall. Below 640px the button becomes a 44px
  // icon-only square (its name is on the button, not the label) and the count loses the
  // "cleared when the server restarts" tail — the hint under the heading already says it.
  const phone = RESPONSIVE_CSS.slice(RESPONSIVE_CSS.indexOf("@media (max-width: 640px)"));
  assert.match(phone, /#clear-done-button \{ width: var\(--tap\); padding: 0; \}/);
  assert.match(phone, /#clear-done-button \.button-label \{ display: none; \}/);
  assert.match(phone, /\.done-count-note,\n\s*\.done-count-sep \{ display: none; \}/);
  // The tail and the dot in front of it are their own spans, so hiding them can't take the count with
  // it — and the dot goes too, or the heading is left ending in a stray separator.
  assert.match(INDEX, /<span class="done-count-sep" aria-hidden="true">·<\/span>/);
  assert.match(INDEX, /<span class="done-count-note">cleared when the server restarts<\/span>/);
});

test("the record's count tail can't be dragged out with the number, and doesn't light up with the heading", () => {
  // The tail rides inside the expander button, so dragging across "12 clips" to copy the count also
  // dragged " · cleared when the server restarts" out of it. The hint under the heading already says
  // the same thing in a line a user can select on purpose.
  //
  // Its colour is pinned for the same reason the count's is: `.done-toggle:hover` brightens the whole
  // button, and a caveat that turns white with the heading reads as though the hover is offering
  // something about it. Only the chevron, the heading and the count are the control.
  assert.match(QUEUE_CSS, /\.done-count-note \{ user-select: none; color: var\(--text-dim\); \}/);
  // Only the tail, not the count: "12 clips" is the thing worth copying.
  const count = /\.done-count \{([^}]*)\}/.exec(QUEUE_CSS)[1];
  assert.doesNotMatch(count, /user-select/, "the count itself stays selectable");
});

test("the phone keeps the primary action full-width and the chips wrapping", () => {
  const phone = RESPONSIVE_CSS.slice(RESPONSIVE_CSS.indexOf("@media (max-width: 640px)"));
  assert.match(phone, /\.action-bar-controls \.btn \{ flex: 1 1 auto; min-width: 0; \}/);
  // A wrapped label doubles the button's height for no reason.
  assert.match(phone, /\.action-bar \.btn \{ white-space: nowrap; \}/);
  // The chips wrap onto a second line. They used to scroll sideways, which hid the counts you hadn't
  // scrolled to — and on a phone the chips are the only way to learn that anything failed at all.
  assert.match(phone, /\.chips \{ flex-wrap: wrap; \}/);
  assert.doesNotMatch(phone, /\.chips \{[^}]*overflow-x: auto/);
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
  // You pressed Add, so the page should show you what arrived. Reopening onto a fetch another tab
  // started is the opposite: nothing was asked for, and stealing the scroll is hostile.
  //
  // Only the closing sentence reveals, and it's reached from `reportEnd`, which a resume with
  // `report: false` never runs — so a sweep (a boot-time pickup) can't reveal anything.
  assert.match(FETCH_FLOW, /if \(added && reveal\) revealGrid\(\);/);
  // A sweep is the boot-time pickup, and it's the only caller that opts out of the reveal.
  assert.match(FETCH_FLOW, /return follow\(startAdd\(\[\], \{ sweep: true, onSnapshot \}\), \{ report: "if-joined", reveal: false \}\);/);
  // The one place `revealGrid` is called is the end-of-fetch report, so nothing else can steal the scroll.
  assert.equal(FETCH_FLOW.match(/revealGrid\(\);/g).length, 1, "one reveal, in one place");
});

test("revealGrid leaves the page alone when there's nothing to reveal or nowhere to go", () => {
  const fn = RENDER.slice(RENDER.indexOf("function revealGrid()"), RENDER.indexOf("/** Move to page"));
  assert.match(fn, /if \(elements\.clipsList\.hidden\) return;/);
  assert.match(fn, /matchMedia\("\(prefers-reduced-motion: reduce\)"\)/);
  assert.match(fn, /behavior: smooth \? "smooth" : "auto"/);
});

// ---- the links box stays put ----

test("a running job leaves the links box alone", () => {
  // The box used to fold into a single "Add more links / Paste links" row for the duration of a fetch
  // or a save, on the theory it was dead weight while the queue filled itself. It wasn't: the box is
  // where the *next* paste goes while the current job is still running, and folding it meant hunting
  // for a button to do something you could see you wanted to do.
  assert.doesNotMatch(INDEX, /id="add-collapsed"|id="expand-add-button"/);
  assert.doesNotMatch(CONTROLS_CSS, /\.add-collapsed/, "and the collapsed row's styles went with it");
  assert.doesNotMatch(RENDER, /addCollapsed|expandAddButton/, "…and so did the renderer's handles");

  // The panel has one shape now. It used to have a "large" look (both lists empty) that spaced its
  // parts wider than "full" — but that gap was the only difference left, so clearing or filling the
  // queue nudged the whole clip-links area. One shape means nothing to toggle, so the whole
  // large/full machinery is gone rather than merely inert.
  const main = fs.readFileSync(path.join(PUBLIC_DIR, "js", "main.js"), "utf8");
  assert.doesNotMatch(RENDER, /setAddMode|addPanel|addFull/, "the renderer holds no add-panel shape state");
  assert.doesNotMatch(main, /setAddMode|syncAddMode/, "…and neither does the page");
  assert.doesNotMatch(CONTROLS_CSS, /\.add-panel\.large/, "…and the stylesheet has no large variant");
});

test("the links box is five rows, so it never shrinks when a queue appears", () => {
  // The box used to be five rows on an empty page and two once anything was queued. The fold read as
  // the box shrinking on its own the moment a clip landed — and worse, the box's height was set inline
  // by `autoGrowLinks`, so an inline height didn't follow the new `rows` and the box could end up
  // smaller than either shape's default. It's five rows as shipped, so there's nothing left to
  // re-measure.
  assert.match(INDEX, /<textarea id="links" rows="5"/);
  assert.doesNotMatch(RENDER, /linksBox\.rows/, "the renderer no longer moves the row count at all");
});

test("the links box grows by its row count, never by an inline height", () => {
  // The box never scrolls vertically and never wraps, so `rows` alone determines its height — which is
  // what lets the server size it for the saved draft before the first paint (src/http/boot-state.js).
  //
  // `autoGrowLinks` used to write `style.height` from `scrollHeight` instead. It landed within two
  // pixels of the same answer, but only after the module script had run, so every refresh resized the
  // box once and pushed the queue and the record section down with it: the single largest layout shift
  // on the page, 0.077 of a 0.10 budget.
  const main = fs.readFileSync(path.join(PUBLIC_DIR, "js", "main.js"), "utf8");
  const grow = main.slice(main.indexOf("function autoGrowLinks()"), main.indexOf("function autoGrowLinks()") + 900);
  assert.match(grow, /linksBox\.rows = rows;/);
  assert.doesNotMatch(grow, /style\.height/, "no inline height, so the CSS and the attribute agree");
  assert.match(grow, /linkRows\(linksBox\.value\)/, "…and the row count comes from the shared helper the server uses");
});

test("the page is dark before its stylesheet arrives, so a refresh never flashes white", () => {
  // A refresh used to flash a white canvas (and light scrollbars, form controls and selection) for the
  // few milliseconds before base.css landed, because nothing told the browser the page is dark until
  // that file applied. The fix is declared twice on purpose: the `<meta>` in the head is read before
  // any stylesheet, and `color-scheme` on `:root` is what keeps it right once CSS is in.
  assert.match(INDEX, /<meta name="color-scheme" content="dark">/);
  // The meta has to be in the head, ahead of the stylesheets — a `color-scheme` read after first
  // paint is too late to stop the flash.
  const head = INDEX.slice(INDEX.indexOf("<head>"), INDEX.indexOf("</head>"));
  assert.ok(
    head.indexOf('name="color-scheme"') < head.indexOf("<title>"),
    "the color-scheme meta is read before the page paints",
  );
  assert.match(BASE_CSS, /:root\s*\{[^}]*color-scheme:\s*dark/, "…and the root carries it once CSS applies");
});

test("the markup's first paint matches the first render, so nothing flashes in then out", () => {
  // The biggest refresh flicker was the empty-state panel: hidden in the markup, but the guaranteed
  // first render (`boot()` draws an empty queue before `adoptStoredQueue()` can fill it) shows it — so
  // it popped in and shoved the done section and footer down ~270px. The filter row had the mirror
  // problem: shown in the markup, hidden by that same first render. Each element's initial `hidden`
  // now matches what `render()` decides for an empty queue, so the common case moves nothing.
  assert.match(INDEX, /<div id="empty" class="empty">/, "the empty state is visible to match the first render");
  assert.match(INDEX, /<div id="filters" class="filters" hidden>/, "the filter row is hidden to match the first render");
  // The renderer's own rules for those two, so the markup can't drift from them unnoticed.
  assert.match(RENDER, /elements\.filters\.hidden = total === 0;/);
  assert.match(RENDER, /elements\.emptyState\.hidden = filtered \? false : total > 0 \|\| finishedIsVisible\(\);/);

  // The template line's text is empty until the filename settings have been read, so drawing it would
  // show a stray " · Change in Settings". It starts hidden and `setFilenameTemplate` reveals it.
  assert.match(INDEX, /<p id="template-line" class="template-line" hidden>/);
  assert.match(RENDER, /elements\.templateLine\.hidden = !text;/);
});

test("the scrollbar's space is reserved, so the column never narrows when the page grows", () => {
  // The first paint laid out at the full window width; the moment the page got tall enough to scroll,
  // the classic scrollbar took its width and every wrapping paragraph re-flowed — a visible jump a
  // fraction of a second after load. Reserving the gutter means the width never changes.
  assert.match(BASE_CSS, /scrollbar-gutter:\s*stable/);
});
