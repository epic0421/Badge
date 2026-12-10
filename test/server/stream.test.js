import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { writeClipToDisk, MULTIPART_MIN_BYTES } from "../../src/cdn/stream.js";

const URL = "https://cdn.medal.tv/mediac/abc.mp4?auth=x";

/**
 * Serves one fixed file of `realBytes` over ranged requests and records the ranges asked for.
 * `delivered` caps what each piece actually sends, which is how a CDN that quietly gives up
 * partway through the file is simulated.
 */
function stubRangedCdn(realBytes, { delivered = null } = {}) {
  const original = globalThis.fetch;
  const file = new Uint8Array(realBytes);
  const ranges = [];

  globalThis.fetch = async (url, options) => {
    const range = options?.headers?.range;
    if (!range) throw new Error("expected a Range header on a multipart fetch");
    ranges.push(range);

    // The probe: one byte plus the file's real length, which is the only size the CDN states.
    if (range === "bytes=0-0") {
      return new Response(new Uint8Array([file[0]]), {
        status: 206,
        headers: { "content-range": `bytes 0-0/${realBytes}` },
      });
    }

    const [, start, end] = /bytes=(\d+)-(\d+)/.exec(range).map(Number);
    const piece = file.slice(start, Math.min(end, realBytes - 1) + 1);
    const sent = delivered === null ? piece : piece.slice(0, delivered);
    return new Response(sent, { status: 206, headers: { "content-length": String(sent.length) } });
  };

  return { file, ranges, restore: () => (globalThis.fetch = original) };
}

function tmpFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "badge-stream-"));
  return { dir, filePath: path.join(dir, "clip.mp4") };
}

function cleanup(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

test("a size claim that understates the file still saves the whole clip", async () => {
  // The claim has to be big enough to take the multipart path — that's the only one that plans
  // its requests from a size. Below the threshold a single request delivers whatever the file is,
  // so a wrong claim there only misleads the progress bar.
  const claimed = MULTIPART_MIN_BYTES;
  const real = claimed + (1 << 20);

  const cdn = stubRangedCdn(real);
  const { dir, filePath } = tmpFile();
  const controller = new AbortController();
  try {
    const written = await writeClipToDisk(URL, claimed, controller.signal, filePath);

    // Planned from the claim, the parts would have stopped a megabyte short and the truncated
    // file would have been renamed into place as a success — that byte count is what the batch
    // reports, and nothing else in the pipeline could tell the file was incomplete.
    assert.equal(written, real, "the file must be the CDN's size, not the page's claim");
    assert.equal(fs.statSync(filePath).size, real);
    assert.ok(cdn.ranges.length > 2, "expected the clip to have been fetched in pieces");
  } finally {
    cdn.restore();
    cleanup(dir);
  }
});

test("a CDN that sends fewer bytes than it promised fails instead of writing a short file", async () => {
  const real = 9 << 20;
  // Every piece comes back 206 but truncated, so nothing looks like a refusal on its own.
  const cdn = stubRangedCdn(real, { delivered: 1 << 20 });
  const { dir, filePath } = tmpFile();
  const controller = new AbortController();
  try {
    await assert.rejects(
      () => writeClipToDisk(URL, null, controller.signal, filePath),
      /bytes/,
      "a short file must be an error, not a saved clip",
    );
  } finally {
    cdn.restore();
    cleanup(dir);
  }
});
