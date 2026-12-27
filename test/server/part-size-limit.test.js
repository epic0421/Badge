import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Config reads this variable when the CDN modules are imported, so set it before those imports.
const BUFFER_BYTES = 1 << 20;
process.env.BUFFER_BYTES = String(BUFFER_BYTES);
const { downloadMemory } = await import("../../src/cdn/memory-budget.js");
const { writeClipToDisk } = await import("../../src/cdn/stream.js");

const URL = "https://cdn.medal.tv/mediac/abc.mp4?auth=x";

test("a ranged part never exceeds a 1 MiB process-wide budget", async () => {
  const real = 32 << 20;
  const file = new Uint8Array(real).fill(7);
  const originalFetch = globalThis.fetch;
  const originalAcquire = downloadMemory.acquire;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "badge-part-size-"));
  const filePath = path.join(dir, "clip.mp4");
  let maxReserved = 0;

  assert.equal(downloadMemory.limit, BUFFER_BYTES, "the test must use BUFFER_BYTES=1 MiB");

  globalThis.fetch = async (url, options) => {
    const range = options?.headers?.range;
    if (range === "bytes=0-0") {
      return new Response(new Uint8Array([file[0]]), {
        status: 206,
        headers: { "content-range": `bytes 0-0/${real}` },
      });
    }
    if (!range) {
      return new Response(file, { status: 200, headers: { "content-length": String(real) } });
    }
    const [, start, end] = /bytes=(\d+)-(\d+)/.exec(range).map(Number);
    const piece = file.slice(start, end + 1);
    return new Response(piece, {
      status: 206,
      headers: {
        "content-range": `bytes ${start}-${end}/${real}`,
        "content-length": String(piece.length),
      },
    });
  };

  downloadMemory.acquire = async (bytes, signal) => {
    const reservation = await originalAcquire.call(downloadMemory, bytes, signal);
    maxReserved = Math.max(maxReserved, downloadMemory.reserved);
    return reservation;
  };

  try {
    const written = await writeClipToDisk(URL, null, new AbortController().signal, filePath);
    assert.equal(written, real, "the complete clip should be downloaded");
    assert.equal(fs.statSync(filePath).size, real);
    assert.ok(maxReserved > 0, "the download should have reserved memory");
    assert.ok(maxReserved <= BUFFER_BYTES, `reserved ${maxReserved} bytes exceeded ${BUFFER_BYTES}`);
    assert.equal(downloadMemory.reserved, 0, "all reservations should be released");
    assert.equal(downloadMemory.waiters.length, 0, "all memory waiters should be released");
  } finally {
    downloadMemory.acquire = originalAcquire;
    globalThis.fetch = originalFetch;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
