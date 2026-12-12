import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { PUBLIC_DIR } from "../../src/config.js";

// The "Retry N failed" button offers back the clips the last batch couldn't write. The list is the
// server's now (see `retryOffer` in src/jobs/download-jobs.js and GET /retry), because a batch runs on
// the server's clock: it can finish with every tab closed, and a page that reloaded an hour later
// still wants to be told which clips it owes another go for. What's left on the page is only the
// button's behaviour, and two rules about it that used to be bugs:
//
//   1. A save request must not drop the offer before the server has answered. A "busy" or an error
//      saves nothing, so the clips the button offers are still exactly the ones worth another go.
//   2. "Clear collection" empties the grid the offer referred to, so the offer goes — and the other
//      tabs are only told about a clear the server has confirmed.
//
// main.js can't be imported by node --test (it uses the `@shared/` import map and a real DOM), so the
// wiring is checked against the source, the same way ./tab-bridge.test.js does it.

const MAIN = fs.readFileSync(path.join(PUBLIC_DIR, "js", "main.js"), "utf8");
const SAVE = fs.readFileSync(path.join(PUBLIC_DIR, "js", "app", "save-flow.js"), "utf8");

/** The body of a named function, from its `function name(` line to the matching close brace. */
function fnBody(source, name) {
  const start = source.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `expected a function named ${name}`);
  let depth = 0;
  let i = source.indexOf("{", start);
  const from = i;
  for (; i < source.length; i++) {
    if (source[i] === "{") depth++;
    else if (source[i] === "}") {
      depth--;
      if (depth === 0) return source.slice(from, i + 1);
    }
  }
  throw new Error(`unbalanced braces reading ${name}`);
}

test("a save request does not drop the retry offer before the server answers", () => {
  const body = fnBody(SAVE, "startSave");
  // The clearing moved out of the request path entirely; a refusal must leave the offer intact.
  assert.doesNotMatch(body, /retryClips\s*=\s*\[\]/, "startSave must not empty the retry set — a busy/error answer saves nothing and should keep it");
  assert.doesNotMatch(body, /setRetryButton\(0\)/, "and must not hide the button before the server accepts");
  assert.doesNotMatch(body, /refreshRetry\(\)/, "nor ask the server, which would answer about the batch that's now running");
});

test("the retry offer is dropped only once the server has accepted the batch", () => {
  const body = fnBody(SAVE, "followSave");
  // The clear is guarded by the accepted status, so the busy/error branches below leave it alone.
  const accepted = /if\s*\(\s*ready\.status\s*===\s*"attached"\s*\)\s*\{[\s\S]*?retryClips\s*=\s*\[\];[\s\S]*?setRetryButton\(0\);[\s\S]*?\}/.exec(body);
  assert.ok(accepted, "expected the retry set to be cleared inside an `attached` guard");
  // And it happens before the busy/error branches, which must therefore fall through untouched.
  const busyAt = body.indexOf('ready.status === "busy"');
  assert.ok(busyAt > accepted.index, "the clear must precede the busy branch, not run after it");
});

test("a finished batch re-reads the offer from the server rather than tallying its own snapshots", async () => {
  // The page used to build the retry list out of the snapshots it happened to be watching, which is
  // why a reload lost it. It asks now, so a tab that joined late, or one that never existed while the
  // batch ran, offers the same clips as the tab that started it.
  assert.match(SAVE, /const offer = await refreshRetry\(\);/, "a finished batch asks the server what it owes");
  assert.doesNotMatch(SAVE, /outcome\.failedCards/, "and no longer reads failures off the snapshots it watched");
  // The re-read is what draws the button, so the button is the server's answer rather than a guess.
  assert.match(fnBody(SAVE, "refreshRetry"), /setRetryButton\(offer\.clips\.length\)/);
  // A server that didn't answer is not a server that said "nothing to retry", so the button stays.
  assert.match(fnBody(SAVE, "refreshRetry"), /if \(!offer\) return null;/);
});

// ---- Clear collection: drop the retry offer, and only announce a confirmed clear ----

test("clearing the collection also drops the retry offer", () => {
  const body = fnBody(MAIN, "doClearCollection");
  // The button is hidden here, and the server's offer is dropped by the DELETE itself; the re-read
  // after a confirmed clear is what leaves the two in agreement.
  assert.match(body, /setRetryButton\(0\);/, "the failed clips are gone, so the button must not offer them");
  assert.match(body, /await save\.refreshRetry\(\);/, "and the page re-reads the server's answer once the clear lands");
});

test("clearing waits for the server before telling the other tabs", () => {
  const body = fnBody(MAIN, "doClearCollection");
  const deleteAt = body.search(/await\s+clearStoredCollection\(\)/);
  const announceAt = body.indexOf("tabBridge.announceCollection()");
  assert.notEqual(deleteAt, -1, "the clear must await the server");
  assert.notEqual(announceAt, -1, "and still announce to siblings");
  assert.ok(announceAt > deleteAt, "the announcement must come after the server confirms the clear");
  // And only when it succeeded — a failed clear must not tell siblings about a clear that didn't happen.
  assert.match(body, /if\s*\(\s*cleared\s*\)\s*\{[\s\S]*?tabBridge\.announceCollection\(\);/);
});

test("a sibling's clear takes the retry button off this tab too", () => {
  // The announcement carries "come and look", and what a tab that looks finds is an empty grid *and*
  // an empty offer — the server drops both in the same DELETE. A tab that only re-read the grid would
  // be left offering to re-download clips it no longer shows.
  const bridge = /onCollection: async \(\) => \{[\s\S]*?await adoptStoredCollection\(\);[\s\S]*?save\.refreshRetry\(\);/.exec(MAIN);
  assert.ok(bridge, "the sibling handler must re-read the grid and the retry offer together");
});

test("a page coming back from a reload or the bfcache asks what it's owed", () => {
  // A batch can finish while no tab is open, so the offer has to be asked for on the way back in —
  // not only after a batch this page happened to watch end.
  assert.match(MAIN, /save\.refreshRetry\(\);/, "boot asks");
  assert.equal(MAIN.match(/save\.refreshRetry\(\)/g).length >= 2, true, "and so does waking from the back/forward cache");
});
