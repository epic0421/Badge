import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { PUBLIC_DIR } from "../../src/config.js";

// The "Retry N failed" button offers back the clips a finished batch couldn't write. The bug this
// pins down: pressing Retry used to empty that list the instant the save was requested — *before* the
// server had answered. If the server said "busy" (another batch running) or was unreachable, nothing
// had been saved, yet the button vanished and the clips were gone from the offer until the next batch
// finished. The list must survive a refusal and only be dropped once the server has accepted the new
// batch.
//
// main.js can't be imported by node --test (it uses the `@shared/` import map and a real DOM), so the
// wiring is checked against the source, the same way ./tab-bridge.test.js does it. The save flow now
// lives in app/save-flow.js; main.js keeps only the "Clear collection" handler that calls into it.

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

test("a save request does not drop the retry list before the server answers", () => {
  const body = fnBody(SAVE, "startSave");
  // The clearing moved out of the request path entirely; a refusal must leave the offer intact.
  assert.doesNotMatch(
    body,
    /retryableFailed\s*=\s*\[\]/,
    "startSave must not empty the retry set — a busy/error answer saves nothing and should keep it",
  );
  assert.doesNotMatch(body, /setRetryButton\(0\)/, "and must not hide the button before the server accepts");
});

test("the retry list is dropped only once the server has accepted the batch", () => {
  const body = fnBody(SAVE, "followSave");
  // The clear is guarded by the accepted status, so the busy/error branches below leave it alone.
  const accepted = /if\s*\(\s*ready\.status\s*===\s*"attached"\s*\)\s*\{[\s\S]*?retryableFailed\s*=\s*\[\];[\s\S]*?setRetryButton\(0\);[\s\S]*?\}/.exec(body);
  assert.ok(accepted, "expected the retry set to be cleared inside an `attached` guard");
  // And it happens before the busy/error branches, which must therefore fall through untouched.
  const busyAt = body.indexOf('ready.status === "busy"');
  assert.ok(busyAt > accepted.index, "the clear must precede the busy branch, not run after it");
});

// ---- Clear collection: reset the retry offer, and only announce a confirmed clear ----

test("clearing the collection also drops the retry offer", () => {
  const body = fnBody(MAIN, "doClearCollection");
  assert.match(body, /save\.resetRetry\(\);/, "the failed clips are gone, so the button must not offer them");
  // ...and the reset really does both halves: the list and the button.
  assert.match(SAVE, /resetRetry:\s*\(\)\s*=>\s*\{\s*\n\s*retryableFailed\s*=\s*\[\];\s*\n\s*setRetryButton\(0\);\s*\n\s*\}/);
});

test("clearing waits for the server before telling the other tabs", () => {
  const body = fnBody(MAIN, "doClearCollection");
  const deleteAt = body.search(/await\s+clearStoredCollection\(\)/);
  const announceAt = body.indexOf("tabBridge.announceCollection()");
  assert.notEqual(deleteAt, -1, "the clear must await the server");
  assert.notEqual(announceAt, -1, "and still announce to siblings");
  assert.ok(announceAt > deleteAt, "the announcement must come after the server confirms the clear");
  // And only when it succeeded — a failed clear must not tell siblings about a clear that didn't happen.
  assert.match(body, /if\s*\(\s*cleared\s*\)\s*tabBridge\.announceCollection\(\);/);
});
