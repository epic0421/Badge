import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "badge-output-root-"));
process.env.OUTPUT_DIR = ROOT;
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "badge-output-root-data-"));

const { batchOutputDir } = await import("../../src/jobs/download-file.js");

test("a deleted output root is recreated for the next batch", async () => {
  try {
    const first = await batchOutputDir("UTC");
    assert.ok(fs.statSync(first).isDirectory());

    fs.rmSync(ROOT, { recursive: true, force: true });
    const second = await batchOutputDir("UTC");
    assert.ok(fs.statSync(second).isDirectory(), "the root and its dated folder must both exist");
  } finally {
    fs.rmSync(ROOT, { recursive: true, force: true });
    fs.rmSync(process.env.DATA_DIR, { recursive: true, force: true });
  }
});
