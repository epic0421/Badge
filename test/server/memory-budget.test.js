import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";

import { MemoryBudget, downloadMemory } from "../../src/cdn/memory-budget.js";
import { writeClipToDisk } from "../../src/cdn/stream.js";

const URL = "https://cdn.medal.tv/mediac/abc.mp4?auth=x";

function rangedResponse(file, start, end) {
  const piece = file.slice(start, end + 1);
  return new Response(piece, {
    status: 206,
    headers: {
      "content-range": `bytes ${start}-${end}/${file.length}`,
      "content-length": String(piece.length),
    },
  });
}

function stubCdn(file) {
  const original = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    const range = options?.headers?.range;
    if (range === "bytes=0-0") {
      return new Response(new Uint8Array([file[0]]), {
        status: 206,
        headers: { "content-range": `bytes 0-0/${file.length}` },
      });
    }
    if (!range) {
      return new Response(file, { status: 200, headers: { "content-length": String(file.length) } });
    }
    const [, start, end] = /bytes=(\d+)-(\d+)/.exec(range).map(Number);
    return rangedResponse(file, start, end);
  };
  return () => (globalThis.fetch = original);
}

function tempFile(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "badge-memory-"));
  return { dir, filePath: path.join(dir, name) };
}

test("a cancelled memory waiter leaves the budget reusable", async () => {
  const budget = new MemoryBudget(8);
  const held = await budget.acquire(8);
  const controller = new AbortController();
  const waiting = budget.acquire(4, controller.signal);
  controller.abort();
  await assert.rejects(waiting, /aborted/);

  budget.release(held);
  assert.equal(budget.reserved, 0);
  const next = await budget.acquire(8);
  budget.release(next);
  assert.equal(budget.reserved, 0);
});

test("simultaneous ranged downloads share the budget through slow disk writes", async () => {
  const real = 9 << 20;
  const file = new Uint8Array(real).fill(3);
  const restoreFetch = stubCdn(file);
  const originalCreateWriteStream = fs.createWriteStream;
  const originalLimit = downloadMemory.limit;
  const { dir, filePath } = tempFile("clip.mp4");
  let maxReserved = 0;
  let sawWaiter = false;

  downloadMemory.limit = 4 << 20;
  fs.createWriteStream = () =>
    new Writable({
      write(chunk, encoding, callback) {
        maxReserved = Math.max(maxReserved, downloadMemory.reserved);
        sawWaiter ||= downloadMemory.waiters.length > 0;
        setTimeout(callback, 5);
      },
    });

  try {
    const writes = [0, 1].map((index) =>
      writeClipToDisk(URL, null, new AbortController().signal, path.join(dir, `clip-${index}.mp4`)),
    );
    assert.deepEqual(await Promise.all(writes), [real, real]);
    assert.equal(maxReserved, downloadMemory.limit, "the shared ceiling should be reached under contention");
    assert.ok(sawWaiter, "one download should wait for another download's reservation");
    assert.equal(downloadMemory.reserved, 0, "all reservations must be released after the writes");
    assert.equal(downloadMemory.waiters.length, 0, "no cancelled or finished waiter should remain");
    assert.ok(fs.existsSync(filePath) === false, "the test writable does not create a file");
  } finally {
    fs.createWriteStream = originalCreateWriteStream;
    downloadMemory.limit = originalLimit;
    restoreFetch();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a buffered writable holds the reservation until its write callback", async () => {
  const real = 9 << 20;
  const file = new Uint8Array(real).fill(5);
  const restoreFetch = stubCdn(file);
  const originalCreateWriteStream = fs.createWriteStream;
  const originalLimit = downloadMemory.limit;
  const { dir, filePath } = tempFile("clip.mp4");
  let firstWrite = true;
  let reservedAtStart = 0;
  let reservedAtCallback = 0;

  downloadMemory.limit = 4 << 20;
  fs.createWriteStream = () =>
    new Writable({
      highWaterMark: real * 2,
      write(chunk, encoding, callback) {
        if (!firstWrite) {
          callback();
          return;
        }
        firstWrite = false;
        reservedAtStart = downloadMemory.reserved;
        setTimeout(() => {
          reservedAtCallback = downloadMemory.reserved;
          callback();
        }, 5);
      },
    });

  try {
    assert.equal(await writeClipToDisk(URL, null, new AbortController().signal, filePath), real);
    assert.ok(reservedAtStart > 0, "the range should own memory while the writable is pending");
    assert.equal(reservedAtCallback, reservedAtStart, "a buffered writable must not release early");
    assert.equal(downloadMemory.reserved, 0);
  } finally {
    fs.createWriteStream = originalCreateWriteStream;
    downloadMemory.limit = originalLimit;
    restoreFetch();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a cancelled ranged attempt releases its reservations", async () => {
  const real = 9 << 20;
  const original = globalThis.fetch;
  const controller = new AbortController();
  const { dir, filePath } = tempFile("clip.mp4");
  let pieces = 0;

  globalThis.fetch = async (url, options) => {
    const range = options?.headers?.range;
    if (range === "bytes=0-0") {
      return new Response(new Uint8Array([0]), {
        status: 206,
        headers: { "content-range": `bytes 0-0/${real}` },
      });
    }
    pieces += 1;
    return new Promise((resolve, reject) => {
      options.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    });
  };

  try {
    const saving = writeClipToDisk(URL, null, controller.signal, filePath);
    while (pieces < 2) await new Promise((resolve) => setTimeout(resolve, 5));
    controller.abort();
    await assert.rejects(saving, /aborted/);
    assert.equal(downloadMemory.reserved, 0);
    assert.equal(downloadMemory.waiters.length, 0);
  } finally {
    globalThis.fetch = original;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("cancellation while a download waits for memory releases its waiter", async () => {
  const real = 9 << 20;
  const file = new Uint8Array(real).fill(6);
  const restoreFetch = stubCdn(file);
  const originalCreateWriteStream = fs.createWriteStream;
  const originalLimit = downloadMemory.limit;
  const { dir, filePath } = tempFile("clip.mp4");
  const controller = new AbortController();

  downloadMemory.limit = 2 << 20;
  fs.createWriteStream = () =>
    new Writable({
      write(chunk, encoding, callback) {
        setTimeout(callback, 20);
      },
    });

  try {
    const saving = writeClipToDisk(URL, null, controller.signal, filePath);
    for (let attempt = 0; attempt < 100 && downloadMemory.waiters.length === 0; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.ok(downloadMemory.waiters.length > 0, "the test should cancel a queued memory waiter");
    controller.abort();
    await assert.rejects(saving, /aborted/);
    assert.equal(downloadMemory.reserved, 0);
    assert.equal(downloadMemory.waiters.length, 0);
  } finally {
    fs.createWriteStream = originalCreateWriteStream;
    downloadMemory.limit = originalLimit;
    restoreFetch();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a failed ranged request releases reservations and waiters", async () => {
  const real = 9 << 20;
  const originalFetch = globalThis.fetch;
  const originalLimit = downloadMemory.limit;
  const { dir, filePath } = tempFile("clip.mp4");
  let pieces = 0;

  downloadMemory.limit = 2 << 20;
  globalThis.fetch = async (url, options) => {
    const range = options?.headers?.range;
    if (range === "bytes=0-0") {
      return new Response(new Uint8Array([0]), {
        status: 206,
        headers: { "content-range": `bytes 0-0/${real}` },
      });
    }
    if (!range) {
      return new Response(new Uint8Array(real), { status: 200, headers: { "content-length": String(real) } });
    }
    pieces += 1;
    if (pieces === 1) throw new Error("socket hung up");
    return new Promise((resolve, reject) => {
      options.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    });
  };

  try {
    await assert.rejects(writeClipToDisk(URL, null, new AbortController().signal, filePath), /socket hung up/);
    assert.equal(downloadMemory.reserved, 0);
    assert.equal(downloadMemory.waiters.length, 0);
  } finally {
    globalThis.fetch = originalFetch;
    downloadMemory.limit = originalLimit;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a ranged retry releases reservations before the whole-file fallback", async () => {
  const real = 9 << 20;
  const file = new Uint8Array(real).fill(4);
  const originalFetch = globalThis.fetch;
  let pieces = 0;
  globalThis.fetch = async (url, options) => {
    const range = options?.headers?.range;
    if (range === "bytes=0-0") {
      return new Response(new Uint8Array([0]), {
        status: 206,
        headers: { "content-range": `bytes 0-0/${real}` },
      });
    }
    if (!range) return new Response(file, { status: 200, headers: { "content-length": String(real) } });
    pieces += 1;
    if (pieces === 1) {
      const [, start, end] = /bytes=(\d+)-(\d+)/.exec(range).map(Number);
      return new Response(new Uint8Array(end - start + 1), {
        status: 206,
        headers: { "content-range": `bytes ${start + 1}-${end + 1}/${real}` },
      });
    }
    const [, start, end] = /bytes=(\d+)-(\d+)/.exec(range).map(Number);
    return rangedResponse(file, start, end);
  };
  const { dir, filePath } = tempFile("clip.mp4");

  try {
    assert.equal(await writeClipToDisk(URL, null, new AbortController().signal, filePath), real);
    assert.equal(downloadMemory.reserved, 0);
    assert.equal(downloadMemory.waiters.length, 0);
    assert.equal(fs.statSync(filePath).size, real);
  } finally {
    globalThis.fetch = originalFetch;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
