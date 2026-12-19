import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { folderWarnings } from "../../src/preflight.js";

// The checks are exercised through `folderWarnings`, which takes the paths outright, rather than
// through `preflightWarnings`, which reads them from `config.js`. Configuration is read once when that
// module is first imported, so a test that tried to point it at a throwaway path would be fighting
// the module cache for the whole suite — and the interesting cases (a file where a folder should be)
// need paths the real configuration can never have.
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "badge-preflight-"));

/**
 * The one case that can't be reproduced portably is a folder that exists but isn't writable: root
 * ignores the mode bits, so the same assertion would pass or fail depending on who ran the suite.
 * "Not writable" is covered by the Docker smoke test in CI, which runs as uid 1000 for certain;
 * everything else — missing, a file in the way, and the happy path — is covered here.
 */
test("two ordinary folders produce no warning, and a missing one is created", () => {
  const out = path.join(ROOT, "case1-out");
  const data = path.join(ROOT, "case1-data");

  assert.deepEqual(folderWarnings([["download folder", out], ["state folder", data]]), [], "a folder the app can make and write is not a problem");
  assert.ok(fs.statSync(out).isDirectory(), "a missing OUTPUT_DIR is created, not complained about");
  assert.ok(fs.statSync(data).isDirectory());
});

test("a file sitting where a folder should be is named, in one sentence", () => {
  const blocker = path.join(ROOT, "case2-blocker");
  fs.writeFileSync(blocker, "a file where a folder needs to be");

  const warnings = folderWarnings([["download folder", blocker]]);
  assert.equal(warnings.length, 1, warnings.join(" | "));
  assert.match(warnings[0], /download folder .* is a file, not a folder/);
  // The point of the whole file: a person reading `docker logs` should not need a stack trace.
  assert.doesNotMatch(warnings[0], /Error|at .*\.js/, warnings[0]);
});

test("both folders being wrong gives two sentences, one per folder", () => {
  const outBlocker = path.join(ROOT, "case3-out");
  const dataBlocker = path.join(ROOT, "case3-data");
  fs.writeFileSync(outBlocker, "x");
  fs.writeFileSync(dataBlocker, "x");

  const warnings = folderWarnings([
    ["download folder", outBlocker],
    ["state folder", dataBlocker],
  ]);
  assert.equal(warnings.length, 2, warnings.join(" | "));
  assert.match(warnings.join("\n"), /download folder/);
  assert.match(warnings.join("\n"), /state folder/);
});

test("a folder nested under a file reports the failure rather than throwing", () => {
  // The shape `OUTPUT_DIR` takes when someone points it inside a regular file — which is exactly how
  // the batch-folder hang in batchOutputDir was found. The preflight has to say so and move on.
  const blocker = path.join(ROOT, "case4-blocker");
  fs.writeFileSync(blocker, "x");

  const warnings = folderWarnings([["download folder", path.join(blocker, "downloads")]]);
  assert.equal(warnings.length, 1, warnings.join(" | "));
  assert.match(warnings[0], /download folder .* could not be created/);
});
