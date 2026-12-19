import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// `OUTPUT_DIR` is itself a regular file.
//
// This is the case that hung a batch forever. `batchOutputDir` made the parent with
// `mkdir(OUTPUT_DIR, { recursive: true })` and treated any `EEXIST` as "this second's folder is
// already taken, try the next suffix" — but `recursive: true` also reports `EEXIST` when a path
// component is a regular file. So every suffix failed the same way, the loop never ended, the job
// never settled, and shutdown waited out its whole deadline for a batch that was only spinning on
// disk calls.
//
// The fix makes the parent `mkdir` a separate, once-per-process step that turns that `EEXIST` into a
// hard stop, and caps the suffix loop regardless. The test is that the call *settles* — rejects with
// a clear message — rather than hanging. A test that awaited the old code would time out, which is
// the failure mode being guarded against.
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "badge-outdir-file-"));
const OUTPUT_DIR = path.join(ROOT, "not-a-folder");
fs.writeFileSync(OUTPUT_DIR, "a file where the output folder needs to be");
process.env.OUTPUT_DIR = OUTPUT_DIR;
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "badge-outdir-file-data-"));

const { batchOutputDir } = await import("../../src/jobs/download-file.js");

test("a batch whose OUTPUT_DIR is a regular file is refused, not looped on", async () => {
  // No timeout of our own: node:test's default would catch a hang, but a hang here should read as
  // "this rejected with the wrong thing" or "this never settled", and the assertion below is the
  // precise version of the first. If the loop were back, this test would fail by timing out.
  await assert.rejects(
    () => batchOutputDir("UTC"),
    (error) => {
      assert.match(error.message, /Could not create the output folder/);
      // The message should name the actual problem, not a generic "folder exists".
      assert.match(error.message, /not a folder|ENOTDIR|not-a-folder/, error.message);
      return true;
    },
    "a file where the output folder should be must be a hard stop, not a retryable collision",
  );
});
