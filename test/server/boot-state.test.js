import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { Readable } from "node:stream";

import { PUBLIC_DIR } from "../../src/config.js";
import { applyBootState, bootState } from "../../src/http/boot-state.js";
import { renderBootRows } from "../../src/http/boot-rows.js";
import { serveStatic } from "../../src/http/static.js";
import { contentSecurityPolicy } from "../../src/http/security-headers.js";
import { getDraft, handleDraft, resetDraft } from "../../src/routes/draft.js";
import { queueStore } from "../../src/queue/store.js";

// The page is served before any JavaScript runs, so whatever the HTML says about the links box, the
// template line, the summary and the Download button is what gets painted. src/http/boot-state.js
// writes the server's answers into those four places on the way out, which is what stops a refresh
// from painting the empty page once and the real page a second later.
//
// The answers are substituted by matching the markup as it exists on disk. That's deliberate — it
// keeps index.html readable, and it means an empty server sends the file out unchanged — but it makes
// the substitutions fragile in a specific way: rename an attribute, reformat a tag, and a swap stops
// matching *silently*, leaving the page exactly as unstable as it was before any of this existed and
// the suite still green. So the first test here is the one that matters most.

const HTML = fs.readFileSync(path.join(PUBLIC_DIR, "index.html"), "utf8");

/** The places the server overwrites, as they appear in the file it reads. */
const TARGETS = [
  ['<meta name="badge:load-instant" content="">', "the empty load-instant meta"],
  ['<meta name="badge:timezone" content="">', "the empty server-timezone meta"],
  ['id="links" rows="5"', "the links box's shipped row count"],
  ['<p id="template-line" class="template-line" hidden>', "the template line, hidden"],
  ['<span id="template-text"></span>', "an empty template sentence"],
  ['<p id="summary" class="summary-line"></p>', "an empty summary line"],
  ['<span id="download-label">Download</span>', "a bare Download label"],
  ['<div id="finished" class="finished" hidden>', "the hidden finished card"],
  ['<p id="finished-summary" class="finished-summary"></p>', "the empty finished summary"],
  ['<p id="finished-dir" class="finished-dir"></p>', "the empty finished directory line"],
  ['<button id="finished-retry" class="btn ghost" type="button" hidden></button>', "the hidden finished retry button"],
  ['<div id="empty" class="empty">', "the initially visible empty queue"],
  ['<p id="status" class="status" role="status" aria-live="polite"></p>', "the empty status line"],
  ['<div id="progress" class="progress" hidden>', "the hidden progress block"],
  ['<p id="progress-caption" class="progress-caption"></p>', "the empty progress caption"],
  ['<div id="progress-fill" class="progress-fill" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0"></div>', "the empty progress fill"],
  ['<span id="progress-percent" class="progress-percent"></span>', "the empty progress percentage"],
  ['<style id="boot-progress-style" nonce="%%CSP_NONCE%%"></style>', "the boot progress style"],
  ['id="filter" class="filter-input"', "the filter input"],
  ['<button id="filter-clear" class="btn-plain filter-clear" type="button" aria-label="Clear filter" hidden>', "the hidden filter clear button"],
  ['<div id="state-filters" class="state-filters" role="group" aria-label="Filter the queue by state"></div>', "the state filters"],
  ['<h3 class="empty-title" id="empty-title">Your queue is empty</h3>', "the empty queue title"],
  ['<p class="empty-hint" id="empty-hint">Paste a profile to add all of its clips, or paste clip links one per line. Downloads run on this machine, so you can close the tab once they start.</p>', "the empty queue hint"],
  ['<ul class="empty-examples" id="empty-examples">', "the empty queue examples"],
  ['<nav id="pager" class="pager" aria-label="Queue pages" hidden>', "the queue pager"],
  ['<p id="pager-info" class="pager-info"></p>', "the queue pager info"],
  ['<div id="pager-pages" class="pager-pages" role="group" aria-label="Go to page"></div>', "the queue page buttons"],
  ['<button id="pager-prev" class="btn-plain pager-nav" type="button">', "the queue previous button"],
  ['<button id="pager-next" class="btn-plain pager-nav" type="button">', "the queue next button"],
  ['<nav id="done-pager" class="pager" aria-label="Done list pages" hidden>', "the done pager"],
  ['<p id="done-pager-info" class="pager-info"></p>', "the done pager info"],
  ['<div id="done-pager-pages" class="pager-pages" role="group" aria-label="Go to page"></div>', "the done page buttons"],
  ['<button id="done-pager-prev" class="btn-plain pager-nav" type="button">', "the done previous button"],
  ['<button id="done-pager-next" class="btn-plain pager-nav" type="button">', "the done next button"],
  ['<p id="done-hint" class="done-hint" hidden>', "the record's non-empty hint, hidden"],
  ['<p id="done-empty" class="done-hint">', "the record's empty line"],
  ['<div id="done-head" class="list-head" hidden>', "the record's column header, hidden"],
  ['<div id="done-list" class="rows" hidden></div>', "the record's rows container, hidden"],
  ['<meta name="badge:running-add" content="">', "the empty running-add meta"],
  ['<meta name="badge:running-save" content="">', "the empty running-save meta"],
  ['autocomplete="off"></textarea>', "the links box, unlocked"],
  ['<button id="cancel-fetch-button" class="btn danger" type="button" hidden>', "the bar's Cancel, hidden"],
  ['<button id="download-button" class="btn primary" type="button" disabled>', "the bar's Download, disabled"],
];

test("every boot-state substitution still matches the shipped markup", () => {
  for (const [target, what] of TARGETS) {
    assert.equal(HTML.split(target).length - 1, 1, `${what} must appear exactly once in index.html`);
  }
});

test("a populated server paints every answer", () => {
  const out = applyBootState(HTML, {
    now: "2026-01-17T14:05:33.000Z",
    rows: 12,
    template: "Minecraft_username_Best-clip-title-ever_2026-01-17_14.05.33",
    summary: "15 clips · about 13 MB",
    label: "Download 15 clips · 13 MB",
    hasDone: true,
  });

  assert.match(out, /<meta name="badge:load-instant" content="2026-01-17T14:05:33\.000Z">/);
  assert.match(out, /id="links" rows="12"/);
  assert.doesNotMatch(out, /id="links" rows="5"/);
  assert.match(out, /<p id="template-line" class="template-line">/);
  assert.match(
    out,
    /<span id="template-text">Files are named like Minecraft_username_Best-clip-title-ever_2026-01-17_14\.05\.33\.mp4<\/span>/,
  );
  assert.match(out, /<p id="summary" class="summary-line">15 clips · about 13 MB<\/p>/);
  assert.match(out, /<span id="download-label">Download 15 clips · 13 MB<\/span>/);

  // The template line's own `hidden` is the only one that goes away.
  assert.equal(out.split('class="template-line" hidden>').length - 1, 0);
});

test("a finished queue paints the completed card instead of the empty panel", () => {
  const out = applyBootState(HTML, {
    rows: 5,
    template: "",
    summary: "Nothing queued",
    label: "Download",
    hasDone: true,
    finished: {
      summary: "1 clip saved · 2 failed · 16 B in total",
      directory: "They're in this server's downloads folder.",
      failed: 2,
    },
  });

  assert.match(out, /<div id="finished" class="finished">/);
  assert.match(out, /<div id="empty" class="empty" hidden>/);
  assert.match(out, /<p id="finished-summary" class="finished-summary">1 clip saved · 2 failed · 16 B in total<\/p>/);
  assert.match(out, /<button id="finished-retry" class="btn ghost" type="button">Retry 2 failed<\/button>/);
});

test("a running fetch paints status and progress in the first HTML", () => {
  const out = applyBootState(HTML, {
    rows: 5,
    template: "",
    summary: "240 clips",
    label: "Download 240 clips",
    hasDone: false,
    status: "Checking file sizes…",
    progress: {
      caption: "Checking file sizes 32 of 240 · running on the server, safe to close this tab",
      fraction: 0.13,
    },
  });

  assert.match(out, /<p id="status" class="status" role="status" aria-live="polite">Checking file sizes…<\/p>/);
  assert.match(out, /<div id="progress" class="progress">/);
  assert.match(out, /Checking file sizes 32 of 240 · running on the server, safe to close this tab/);
  assert.match(out, /aria-valuenow="13"/);
  assert.doesNotMatch(out, /style="width:/, "boot HTML must not violate the style CSP");
  assert.match(out, /<span id="progress-percent" class="progress-percent">13%<\/span>/);
});

test("a determinate progress bar has a CSP-safe initial width", () => {
  const out = applyBootState(HTML, {
    rows: 5,
    template: "",
    summary: "240 clips",
    label: "Download 240 clips",
    hasDone: false,
    progress: { caption: "Checking file sizes", fraction: 0.13 },
  });
  assert.match(out, /<style id="boot-progress-style" nonce="%%CSP_NONCE%%">#progress-fill \{ width: 13\.00%; \}<\/style>/);
});

test("the progress style uses the response nonce", () => {
  const html = HTML.replaceAll("%%CSP_NONCE%%", "test-nonce");
  const out = applyBootState(html, { progress: { caption: "Checking file sizes", fraction: 0.13 } }, "test-nonce");
  assert.match(out, /<style id="boot-progress-style" nonce="test-nonce">#progress-fill \{ width: 13\.00%; \}<\/style>/);
  assert.match(contentSecurityPolicy("test-nonce"), /style-src 'self' 'nonce-test-nonce'/);
});

test("stored queue state filters and pager are present in the first HTML", () => {
  queueStore.reset();
  try {
    queueStore.addClips(Array.from({ length: 13 }, (_, i) => ({ link: `https://medal.tv/clips/${i}`, title: `Clip ${i}` })));
    const out = applyBootState(HTML, bootState());
    assert.equal(out.match(/data-state-filter=/g)?.length, 5);
    assert.match(out, /data-state-filter="waiting"[^>]*>Waiting for link<span class="state-filter-count">13<\/span>/);
    assert.match(out, /<nav id="pager" class="pager" aria-label="Queue pages">/);
    assert.match(out, /Page 1 of 2 · showing 1–12 of 13/);
    assert.match(out, /aria-current="page"/);
    assert.match(out, /<button id="pager-prev" class="btn-plain pager-nav" type="button" disabled>/);
  } finally {
    queueStore.reset();
  }
});

test("stored done rows render their pager in the first HTML", () => {
  queueStore.reset();
  try {
    for (let i = 0; i < 13; i += 1) {
      const link = `https://medal.tv/clips/done-${i}`;
      queueStore.addClips([{ link, title: `Done ${i}` }]);
      queueStore.markSaved(link, `${i}.mp4`, "t");
    }
    const out = applyBootState(HTML, bootState());
    assert.match(out, /<nav id="done-pager" class="pager" aria-label="Done list pages">/);
    assert.match(out, /Page 1 of 2 · showing 1–12 of 13/);
    assert.match(out, /<button id="done-pager-prev" class="btn-plain pager-nav" type="button" disabled>/);
  } finally {
    queueStore.reset();
  }
});

test("an indeterminate fetch paints a visible sliding bar", () => {
  const out = applyBootState(HTML, {
    rows: 5,
    template: "",
    summary: "",
    label: "Download",
    hasDone: false,
    status: "Reading Medal links… 4 clips so far",
    progress: {
      caption: "Medal's pages are still arriving — a profile's feed has no length, so there's no total to fill against yet",
      fraction: "indeterminate",
    },
  });

  assert.match(out, /<div id="progress" class="progress">/);
  assert.match(out, /class="progress-fill progress-fill--indeterminate"/);
  assert.match(out, /<span id="progress-percent" class="progress-percent"><\/span>/);
});

test("the served links box contains the draft, escaped", () => {
  const out = applyBootState(HTML, {
    rows: 5,
    template: "",
    summary: "",
    label: "Download",
    hasDone: false,
    draft: "first\n</textarea><script>alert(1)</script>&",
  });

  assert.match(out, /<textarea[^>]*>first\n&lt;\/textarea&gt;&lt;script&gt;alert\(1\)&lt;\/script&gt;&amp;<\/textarea>/);
});

test("a value holding $& is inserted literally, not expanded by String.replace", () => {
  // `swap` replaces with a function, not a string, because a string replacement expands `$&`, `$'`
  // and `` $` ``. None of the injected values can hold a bare `$&` today — `escapeHtml` turns the `&`
  // into `&amp;` first — but the sequence `$&amp;` still contains `$&`, and a string replacement
  // would splice the matched markup into the middle of it. A swap that is safe only because of what
  // its callers happen to pass is a trap for the next one.
  const out = applyBootState(HTML, {
    now: "",
    rows: 5,
    template: "$&$'x",
    summary: "",
    label: "Download",
    hasDone: false,
  });

  // The escaped form of the value, inserted verbatim.
  assert.match(out, /Files are named like \$&amp;\$&#39;x\.mp4/);
  // The tell-tale of the bug: `$&` would have re-inserted the matched `<span …></span>` here, so the
  // template-text span would appear more than once.
  assert.equal(out.split('<span id="template-text">').length - 1, 1, "$& must not splice the matched markup back in");
});

test("an empty server sends the markup out unchanged", () => {
  // This is the case a fresh process is in, and the one the markup tests read the file against. If it
  // ever stops holding, the shipped HTML and the served HTML have quietly diverged.
  assert.equal(applyBootState(HTML, { rows: 5, template: "", summary: "", label: "Download", hasDone: false }), HTML);
});

test("a fetch that is still adding clips locks the add side in the markup itself", () => {
  // The metas are read by the module script, and the module script runs after the first paint — which
  // is the moment the page is clickable. A refresh mid-fetch used to offer a live links box and no way
  // to stop the job for a frame or two; locking the controls in the HTML is what closes that.
  const out = applyBootState(HTML, {
    rows: 5,
    template: "",
    summary: "",
    label: "Download",
    hasDone: false,
    addPhase: "reading",
    saveRunning: false,
  });

  assert.match(out, /<meta name="badge:running-add" content="reading">/);
  assert.match(out, /<textarea id="links" rows="5"[^>]*disabled>/);
  assert.match(out, /<button id="cancel-fetch-button" class="btn danger" type="button">/);
  assert.match(out, /<button id="download-button" class="btn primary" type="button" disabled hidden>/);
  // The save meta stays empty — nothing is downloading.
  assert.match(out, /<meta name="badge:running-save" content="">/);
});

test("a saved draft does not defeat the first-frame fetch lock", () => {
  const out = applyBootState(HTML, {
    rows: 5,
    template: "",
    summary: "",
    label: "Download",
    hasDone: false,
    draft: "https://medal.tv/u/exampleuser",
    addPhase: "reading",
    saveRunning: false,
  });

  assert.match(out, /<textarea id="links" rows="5"[^>]*disabled>https:\/\/medal\.tv\/u\/exampleuser<\/textarea>/);
});

test("a fetch that is only measuring sizes locks the bar but not the links box", () => {
  // `sizing` is the one add phase in which no more clips can arrive, so a Download press and a fresh
  // paste are both safe. The bar's Cancel still has to be reachable, because the job is still running.
  const out = applyBootState(HTML, {
    rows: 5,
    template: "",
    summary: "",
    label: "Download",
    hasDone: false,
    addPhase: "sizing",
    saveRunning: false,
  });

  assert.match(out, /<meta name="badge:running-add" content="sizing">/);
  assert.doesNotMatch(out, /<textarea id="links" rows="5"[^>]*disabled>/);
  assert.match(out, /<button id="cancel-fetch-button" class="btn danger" type="button">/);
  assert.match(out, /<button id="download-button" class="btn primary" type="button" disabled hidden>/);
});

test("a running save paints cancel controls in the first HTML", () => {
  const out = applyBootState(HTML, { saveRunning: true });
  assert.match(out, /<button id="download-button" class="btn danger" type="button">/);
  assert.match(out, /<span id="download-label">Cancel download<\/span>/);
  assert.match(out, /<svg class="icon" id="download-icon" hidden/);
  assert.match(out, /<svg class="icon" id="cancel-icon"[^>]*aria-hidden="true">/);
});

test("a running download locks the file-name section through its meta", () => {
  // The save side is only named here, not locked in the markup: the renderer can't be told a save is
  // running before it has the queue to repaint from without wiping the summary line painted above.
  const out = applyBootState(HTML, {
    rows: 5,
    template: "",
    summary: "",
    label: "Download",
    hasDone: false,
    addPhase: null,
    saveRunning: true,
  });

  assert.match(out, /<meta name="badge:running-save" content="running">/);
  assert.match(out, /<meta name="badge:running-add" content="">/);
  assert.doesNotMatch(out, /<textarea id="links" rows="5"[^>]*disabled>/);
  assert.match(out, /<button id="cancel-fetch-button" class="btn danger" type="button" hidden>/);
});

test("a finished add phase does not show Cancel fetch during a download", () => {
  const out = applyBootState(HTML, {
    rows: 5,
    template: "",
    summary: "",
    label: "Download",
    hasDone: false,
    addPhase: "done",
    saveRunning: true,
  });

  assert.match(out, /<meta name="badge:running-add" content="">/);
  assert.match(out, /<meta name="badge:running-save" content="running">/);
  assert.match(out, /<button id="cancel-fetch-button" class="btn danger" type="button" hidden>/);
  assert.match(out, /<button id="download-button" class="btn danger" type="button">/);
  assert.match(out, /<span id="download-label">Cancel download<\/span>/);
  assert.doesNotMatch(out, /<button id="download-button" class="btn primary" type="button" disabled hidden>/);
});

test("an idle server leaves the job metas empty and the controls alone", () => {
  // The shape `bootState()` actually returns when nothing is running: both facts present and both
  // negative. The test above covers the older shape that omits them entirely.
  const out = applyBootState(HTML, {
    rows: 5,
    template: "",
    summary: "",
    label: "Download",
    hasDone: false,
    addPhase: null,
    saveRunning: false,
  });

  assert.equal(out, HTML);
});

test("a record on the server paints the record's populated shape", () => {
  // The shipped markup shows an empty record. When the store has saved clips, the server has to reveal
  // the hint, the column header and the rows and hide the "Nothing has been saved" line — otherwise the
  // renderer corrects it a frame later and the fold visibly flickers on a refresh.
  const out = applyBootState(HTML, { rows: 5, template: "", summary: "", label: "Download", hasDone: true });

  assert.match(out, /<p id="done-hint" class="done-hint"><b>Download again<\/b>/);
  assert.match(out, /<p id="done-empty" class="done-hint" hidden>/);
  assert.match(out, /<div id="done-head" class="list-head">\s*<span class="cell cell-select">/);
  assert.match(out, /<div id="done-list" class="rows"><\/div>/);
});

test("an empty record leaves the shipped empty shape alone", () => {
  const out = applyBootState(HTML, { rows: 5, template: "", summary: "", label: "Download", hasDone: false });

  assert.match(out, /<p id="done-hint" class="done-hint" hidden>/);
  assert.match(out, /<p id="done-empty" class="done-hint">Nothing has been saved/);
  assert.match(out, /<div id="done-head" class="list-head" hidden>/);
  assert.match(out, /<div id="done-list" class="rows" hidden><\/div>/);
});

test("the injected strings are escaped", () => {
  // Nothing the app produces today can hold markup — the template sentence is built from a fixed clip
  // and a validated settings shape — but these are the only values in the app that reach the page as
  // HTML rather than as `textContent`, so the guard is worth a test of its own.
  const out = applyBootState(HTML, {
    rows: 5,
    template: 'a"b<c&d',
    summary: "<script>1</script>",
    label: "Download & tick",
  });

  assert.match(out, /Files are named like a&quot;b&lt;c&amp;d\.mp4/);
  assert.match(out, /<p id="summary" class="summary-line">&lt;script&gt;1&lt;\/script&gt;<\/p>/);
  assert.match(out, /<span id="download-label">Download &amp; tick<\/span>/);
  assert.equal(out.includes("<script>1</script>"), false);
});

test("boot status and progress strings are escaped", () => {
  const out = applyBootState(HTML, {
    rows: 5,
    template: "",
    summary: "",
    label: "Download",
    hasDone: false,
    status: "<script>1</script>",
    progress: { caption: "<img src=x onerror=alert(1)>", fraction: "indeterminate" },
  });

  assert.match(out, /&lt;script&gt;1&lt;\/script&gt;/);
  assert.match(out, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.equal(out.includes("<script>1</script>"), false);
  assert.equal(out.includes("<img src=x onerror=alert(1)>"), false);
});

test("bootState reads the live draft, queue and settings", async () => {
  // The draft and the queue are process-wide singletons, so this test owns them for its duration.
  await putDraft("https://medal.tv/clips/1\nhttps://medal.tv/clips/2\nhttps://medal.tv/clips/3");
  try {
    const state = bootState();
    assert.equal(state.rows, 5, "three lines still fits the shipped five rows");
    assert.ok(state.template.length > 0, "the default settings name something");
    assert.equal(state.summary, "", "nothing queued yet");
    assert.equal(state.label, "Download");

    queueStore.addClips([
      { link: "https://medal.tv/clips/1/x", title: "One" },
      { link: "https://medal.tv/clips/2/x", title: "Two" },
    ]);
    const uncounted = bootState();
    assert.equal(uncounted.summary, "2 clips", "unprobed sizes hold the byte clause back");
    assert.equal(uncounted.label, "Download 2 clips");

    queueStore.stampSizes([
      { link: "https://medal.tv/clips/1/x", size: 5_000_000, probed: true },
      { link: "https://medal.tv/clips/2/x", size: 8_000_000, probed: true },
    ]);
    const sized = bootState();
    assert.equal(sized.summary, "2 clips · about 12 MB");
    assert.equal(sized.label, "Download 2 clips · 12 MB");
  } finally {
    queueStore.reset();
    resetDraft();
  }
});

test("the served page carries the boot state, and an empty one doesn't", async () => {
  const empty = await getPage();
  assert.match(empty, /id="links" rows="5"/);
  assert.match(empty, /<p id="summary" class="summary-line"><\/p>/);
  assert.match(empty, /<span id="download-label">Download<\/span>/);

  await putDraft("a\nb\nc\nd\ne\nf");
  queueStore.addClips([{ link: "https://medal.tv/clips/9/x", title: "Nine", size: 2_000_000, probed: true }]);
  try {
    const page = await getPage();
    assert.match(page, /id="links" rows="6"/);
    assert.match(page, /<textarea[^>]*>a\nb\nc\nd\ne\nf<\/textarea>/);
    assert.match(page, /<p id="summary" class="summary-line">1 clip · about 1.9 MB<\/p>/);
    assert.match(page, /<span id="download-label">Download 1 clip · 1.9 MB<\/span>/);
    // The nonce rewrite still happens, and the marker never survives into the body. Three inline
    // scripts and the boot progress style carry it; the module tag doesn't need one, since `'self'` covers it.
    assert.equal(page.includes("%%CSP_NONCE%%"), false);
    assert.equal(page.split('nonce="').length - 1, 4, "the import map, fold scripts, and progress style each carry the nonce");
    // The load instant is stamped on every real serve, so the browser can name the preview at the
    // same second the server named the sentence.
    assert.match(page, /<meta name="badge:load-instant" content="\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z">/);
  } finally {
    queueStore.reset();
    resetDraft();
  }
});

test("stored queue and done rows are present in the initial HTML", () => {
  queueStore.reset();
  try {
    const queued = "https://medal.tv/clips/queued";
    const saved = "https://medal.tv/clips/saved";
    queueStore.addClips([
      { link: queued, title: "A <queued>", url: "https://cdn.medal.tv/queued.mp4", size: 100, probed: true },
      { link: saved, title: "Saved", url: "https://cdn.medal.tv/saved.mp4", size: 100, probed: true },
    ]);
    queueStore.markSaved(saved, "saved.mp4", "t");
    const out = applyBootState(HTML, bootState());
    assert.match(out, /<div id="clips" class="rows"><div class="row/);
    assert.match(out, /A &lt;queued&gt;/);
    assert.match(out, /<span class="badge badge-queued">Queued<\/span>/);
    assert.match(out, /class="btn-plain row-action"[^>]*><svg/);
    assert.match(out, /<div id="done-list" class="rows"><div class="row/);
    assert.match(out, /saved.mp4/);
    assert.match(out, /<span id="done-count" class="done-count">\(1 · 100 B\)<\/span>/);
    assert.match(out, /<div id="empty" class="empty" hidden>/);
  } finally {
    queueStore.reset();
  }
});

test("the initial HTML uses the requested page and waiting view", () => {
  queueStore.reset();
  const cards = Array.from({ length: 13 }, (_, index) => ({
    link: `https://medal.tv/clips/${index}/clip`,
    url: index === 0 ? "" : `https://cdn.medal.tv/${index}.mp4`,
    title: `Clip ${index}`,
    size: 16,
    probed: true,
  }));
  queueStore.addClips(cards);
  try {
    const secondPage = applyBootState(HTML, bootState(new Date(), { page: 1, stateFilter: "all", filter: "Clip" }));
    assert.match(secondPage, /Page 2 of 2 · showing 13–13 of 13/);
    assert.match(secondPage, /Clip 12/);
    assert.doesNotMatch(secondPage, /Clip 0/);

    const waiting = applyBootState(HTML, bootState(new Date(), { page: 0, stateFilter: "waiting", filter: "Clip" }));
    assert.match(waiting, /data-state-filter="waiting" aria-pressed="true"/);
    assert.match(waiting, /Clip 0/);
    assert.doesNotMatch(waiting, /Clip 1/);

    const noMatch = applyBootState(HTML, bootState(new Date(), { page: 0, stateFilter: "waiting", filter: "NoMatch" }));
    assert.match(noMatch, /id="filter" class="filter-input" value="NoMatch"/);
    assert.match(noMatch, /<div id="empty" class="empty filtered">/);
    assert.match(noMatch, /No clips match/);
    assert.match(noMatch, /Clear the filter to see all 13 clips\./);
  } finally {
    queueStore.reset();
  }
});

test("the initial HTML uses the requested done page", () => {
  queueStore.reset();
  const cards = Array.from({ length: 13 }, (_, index) => ({
    link: `https://medal.tv/clips/${index}/clip`,
    url: `https://cdn.medal.tv/${index}.mp4`,
    title: `Clip ${index}`,
    size: 16,
    probed: true,
  }));
  queueStore.addClips(cards);
  for (const card of cards) queueStore.markSaved(card.link, `saved-${card.title}.mp4`, "t");
  try {
    const state = bootState(new Date(), { page: 0, stateFilter: "all", filter: "", donePage: 1 });
    assert.match(state.donePager.info, /Page 2 of 2 · showing 13–13 of 13/);
    assert.match(state.doneRows, /Clip 0/);
    assert.doesNotMatch(state.doneRows, /Clip 12/);
  } finally {
    queueStore.reset();
  }
});

test("a store that throws costs the boot state, not the page", async () => {
  // static.js wraps the call for exactly this: an unreadable store degrades to the old behaviour —
  // the shipped markup, which the renderer corrects a moment later — rather than failing the request.
  const realGet = queueStore.get;
  const realDone = queueStore.getDone;
  queueStore.get = () => {
    throw new Error("unavailable");
  };
  queueStore.getDone = () => {
    throw new Error("unavailable");
  };
  try {
    const page = await getPage();
    assert.match(page, /<title>Badge<\/title>/);
    assert.match(page, /<p id="summary" class="summary-line"><\/p>/);
  } finally {
    queueStore.get = realGet;
    queueStore.getDone = realDone;
  }
});

test("an unmeasured size says calculating in the initial HTML", () => {
  const rows = renderBootRows([{
    link: "https://medal.tv/clips/1",
    url: "https://cdn.medal.tv/1.mp4",
    size: 0,
    probed: false,
  }], "queue");
  assert.match(rows, />calculating</);
  assert.doesNotMatch(rows, />size status</);
});

test("initial thumbnails have explicit dimensions and safe loading attributes", () => {
  const rows = renderBootRows([{
    link: "https://medal.tv/clips/1",
    url: "https://cdn.medal.tv/1.mp4",
    thumbnail: "https://cdn.medal.tv/thumb.jpg",
    size: 100,
    probed: true,
  }], "queue");
  assert.match(rows, /width="76" height="43" loading="lazy" decoding="async" referrerpolicy="no-referrer"/);
});

// ---------------------------------------------------------------------------

async function putDraft(text) {
  const request = Readable.from([Buffer.from(JSON.stringify({ text }))]);
  request.method = "PUT";
  request.url = "/draft";
  request.headers = { "content-type": "application/json" };
  await handleDraft(request, {
    headersSent: false,
    writeHead() {
      return this;
    },
    end() {
      return this;
    },
    setHeader() {},
  });
  assert.equal(getDraft(), text, "the fixture wrote");
}

/** Fetches "/" from a throwaway server that only serves static files. */
function getPage() {
  return new Promise((resolve, reject) => {
    const server = http.createServer((request, response) => {
      serveStatic(request, response, new URL(request.url, "http://127.0.0.1").pathname);
    });
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      http
        .get({ host: "127.0.0.1", port, path: "/" }, (response) => {
          let body = "";
          response.setEncoding("utf8");
          response.on("data", (chunk) => {
            body += chunk;
          });
          response.on("end", () => {
            server.close();
            resolve(body);
          });
        })
        .on("error", (error) => {
          server.close();
          reject(error);
        });
    });
  });
}
