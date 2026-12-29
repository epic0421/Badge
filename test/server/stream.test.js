import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { writeClipToDisk, MULTIPART_MIN_BYTES } from "../../src/cdn/stream.js";

const URL = "https://cdn.medal.tv/mediac/abc.mp4?auth=x";

/**
 * Serves one fixed file of `realBytes`, over ranged requests *and* over a plain GET, and records
 * the ranges asked for. `delivered` caps what each response actually sends, which is how a CDN that
 * quietly gives up partway through the file is simulated — on both paths, so a test that expects a
 * failure can't be rescued by the fallback it also exercises.
 */
function stubRangedCdn(realBytes, { delivered = null } = {}) {
  const original = globalThis.fetch;
  const file = new Uint8Array(realBytes);
  const ranges = [];

  globalThis.fetch = async (url, options) => {
    const range = options?.headers?.range;
    // A plain GET: the whole file, which is what the single-stream fallback asks for. A truncated
    // one still advertises the real length — that's the whole point of the check, and a response
    // that lied about its own length consistently would be indistinguishable from a short file.
    if (!range) {
      return new Response(delivered === null ? file : file.slice(0, delivered), {
        status: 200,
        headers: { "content-length": String(realBytes) },
      });
    }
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
    // A real 206 states both the window it is serving and the whole file's length; the header is
    // what the downloader checks each piece against.
    return new Response(sent, {
      status: 206,
      headers: {
        "content-range": `bytes ${start}-${start + sent.length - 1}/${realBytes}`,
        "content-length": String(sent.length),
      },
    });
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

test("a piece that fails cancels the pieces still in flight", async () => {
  // The CDN gives eight sockets to the whole server, so a clip that has already failed and is still
  // holding four of them is four sockets the *next* clip can't use — and it stays that way until each
  // piece's 30s idle timer runs out. A missing piece can never be stitched back in, so the rest of the
  // file is worthless the moment one is lost.
  const real = 9 << 20;
  const original = globalThis.fetch;
  const hung = [];

  globalThis.fetch = async (url, options) => {
    const range = options?.headers?.range;
    // The single-stream fallback: one plain GET of the whole file, which is what the clip is saved
    // from once a piece has gone missing.
    if (!range) {
      return new Response(new Uint8Array(real), { status: 200, headers: { "content-length": String(real) } });
    }
    if (range === "bytes=0-0") {
      return new Response(new Uint8Array([0]), {
        status: 206,
        headers: { "content-range": `bytes 0-0/${real}` },
      });
    }

    const start = Number(/bytes=(\d+)-/.exec(range)[1]);
    // A window shifted by one byte: the CDN answered the range wrongly, which is the one failure the
    // single-stream fallback is for.
    if (start === 0) {
      const [, , end] = /bytes=(\d+)-(\d+)/.exec(range).map(Number);
      return new Response(new Uint8Array(end - start + 1), {
        status: 206,
        headers: { "content-range": `bytes ${start + 1}-${end + 1}/${real}` },
      });
    }

    // Every other piece sits there, which is what an unresponsive CDN does. It only ever finishes if
    // the caller gives up on it — and that's the thing under test.
    return new Promise((resolve, reject) => {
      const piece = { range, aborted: false };
      hung.push(piece);
      options.signal.addEventListener("abort", () => {
        piece.aborted = true;
        reject(new Error("aborted"));
      });
    });
  };

  const { dir, filePath } = tmpFile();
  try {
    const written = await writeClipToDisk(URL, null, new AbortController().signal, filePath);
    assert.ok(hung.length >= 2, `expected the rest of the file to have been requested, saw ${hung.length}`);
    assert.ok(
      hung.every((h) => h.aborted),
      `every in-flight piece should have been cancelled: ${JSON.stringify(hung)}`,
    );
    assert.equal(written, real, "the clip should still have been saved by the fallback");
  } finally {
    globalThis.fetch = original;
    cleanup(dir);
  }
});

test("a piece lost to the network fails the clip without a second whole-file attempt", async () => {
  // The fallback is for a CDN that won't serve ranges, not for a connection that dropped. Retrying a
  // network failure as one plain request — and then again when `saveClip` retries with a fresh url —
  // let one bad moment cost four full reads of the same clip, each with its own 30s idle timeout.
  const real = 9 << 20;
  const original = globalThis.fetch;
  const asked = [];

  globalThis.fetch = async (url, options) => {
    const range = options?.headers?.range;
    asked.push(range ?? "whole");
    if (range === "bytes=0-0") {
      return new Response(new Uint8Array([0]), { status: 206, headers: { "content-range": `bytes 0-0/${real}` } });
    }
    throw new Error("socket hung up");
  };

  const { dir, filePath } = tmpFile();
  try {
    await assert.rejects(() => writeClipToDisk(URL, null, new AbortController().signal, filePath), /socket hung up/);
    assert.ok(
      !asked.includes("whole"),
      `a network failure must not spend a second whole-file request: ${asked.join(", ")}`,
    );
  } finally {
    globalThis.fetch = original;
    cleanup(dir);
  }
});

test("a cancelled save cancels the pieces it had already launched", async () => {
  // The other direction: nothing has failed, the user just pressed Cancel. The pieces are the last
  // thing still talking to the CDN, and each one is a socket held for its full 30s timeout otherwise.
  const real = 9 << 20;
  const original = globalThis.fetch;
  const hung = [];

  globalThis.fetch = async (url, options) => {
    const range = options?.headers?.range;
    if (range === "bytes=0-0") {
      return new Response(new Uint8Array([0]), {
        status: 206,
        headers: { "content-range": `bytes 0-0/${real}` },
      });
    }
    return new Promise((resolve, reject) => {
      const piece = { aborted: false };
      hung.push(piece);
      options.signal.addEventListener("abort", () => {
        piece.aborted = true;
        reject(new Error("aborted"));
      });
    });
  };

  const { dir, filePath } = tmpFile();
  const controller = new AbortController();
  try {
    const saving = writeClipToDisk(URL, null, controller.signal, filePath);
    // Let the probe land and the pieces be launched.
    while (hung.length < 2) await new Promise((resolve) => setTimeout(resolve, 5));
    controller.abort();

    await assert.rejects(() => saving, /aborted/);
    assert.ok(hung.every((h) => h.aborted), "a cancelled job leaves nothing fetching");
  } finally {
    globalThis.fetch = original;
    cleanup(dir);
  }
});

test("a cancellation between the size probe and range launch starts no pieces", async () => {
  const real = 9 << 20;
  const controller = new AbortController();
  const original = globalThis.fetch;
  let pieces = 0;
  globalThis.fetch = async (url, options) => {
    if (options?.headers?.range === "bytes=0-0") {
      controller.abort();
      return new Response(new Uint8Array([0]), {
        status: 206,
        headers: { "content-range": `bytes 0-0/${real}` },
      });
    }
    pieces += 1;
    return new Response(new Uint8Array(real), { status: 200, headers: { "content-length": String(real) } });
  };
  const { dir, filePath } = tmpFile();
  try {
    await assert.rejects(() => writeClipToDisk(URL, real, controller.signal, filePath));
    assert.equal(pieces, 0, "an already-cancelled range walk must not launch requests");
  } finally {
    globalThis.fetch = original;
    cleanup(dir);
  }
});

// The single-request path used to accept any status under 400 and write whatever body came with
// it. A CDN answering 204 wrote a zero-byte file; a 403 wrote its error page; a 404 off an expired
// signed link wrote "Not Found". All three were then renamed into place, stamped with the clip's
// date, moved to the done list and reported to the user as saved — and nothing downstream could
// tell them from a real clip.
test("a CDN error response is never written as a clip", async () => {
  const original = globalThis.fetch;
  for (const status of [204, 403, 404, 500]) {
    globalThis.fetch = async () =>
      new Response("Access Denied", { status, headers: { "content-length": "13" } });
    const { dir, filePath } = tmpFile();
    try {
      await assert.rejects(
        () => writeClipToDisk(URL, null, new AbortController().signal, filePath),
        new RegExp(String(status)),
        `a ${status} must be an error`,
      );
      assert.equal(fs.existsSync(filePath), false, `a ${status} must leave no file behind`);
    } finally {
      cleanup(dir);
    }
  }
  globalThis.fetch = original;
});

test("a redirect with no Location is refused rather than written", async () => {
  const original = globalThis.fetch;
  // `fetchVideo` follows hops that name a place to go; a 3xx that doesn't is the one it hands back,
  // and its (empty) body used to become an empty saved clip.
  globalThis.fetch = async () => new Response(null, { status: 302 });
  const { dir, filePath } = tmpFile();
  try {
    await assert.rejects(() => writeClipToDisk(URL, null, new AbortController().signal, filePath), /302/);
    assert.equal(fs.existsSync(filePath), false);
  } finally {
    globalThis.fetch = original;
    cleanup(dir);
  }
});

test("a single-request download that arrives short of its own content-length fails", async () => {
  // The multipart path already checks its byte count. This is the other half: a CDN or proxy that
  // closes the stream early under a 200, where the only statement of the file's length is the
  // response's own header. Without the check, the truncated file is renamed and counted as saved.
  const original = globalThis.fetch;
  const whole = new Uint8Array(64 * 1024);
  globalThis.fetch = async () =>
    new Response(whole.slice(0, whole.length / 2), {
      status: 200,
      headers: { "content-length": String(whole.length) },
    });
  const { dir, filePath } = tmpFile();
  try {
    await assert.rejects(
      () => writeClipToDisk(URL, null, new AbortController().signal, filePath),
      /bytes/,
      "a short body must be an error, not a saved clip",
    );
  } finally {
    globalThis.fetch = original;
    cleanup(dir);
  }
});

test("a complete single-request download still saves", async () => {
  const original = globalThis.fetch;
  const whole = new Uint8Array(64 * 1024).fill(7);
  globalThis.fetch = async () =>
    new Response(whole, { status: 200, headers: { "content-length": String(whole.length) } });
  const { dir, filePath } = tmpFile();
  try {
    const written = await writeClipToDisk(URL, null, new AbortController().signal, filePath);
    assert.equal(written, whole.length);
    assert.equal(fs.statSync(filePath).size, whole.length);
  } finally {
    globalThis.fetch = original;
    cleanup(dir);
  }
});

test("a body the CDN never stated a length for is still saved whole", async () => {
  // Chunked transfer encoding sends no content-length, so there's nothing to check the body against
  // — and a chunked 200 is a perfectly normal complete file. The check has to be conditional.
  const original = globalThis.fetch;
  const whole = new Uint8Array(32 * 1024).fill(9);
  globalThis.fetch = async () => new Response(whole, { status: 200 });
  const { dir, filePath } = tmpFile();
  try {
    assert.equal(await writeClipToDisk(URL, null, new AbortController().signal, filePath), whole.length);
  } finally {
    globalThis.fetch = original;
    cleanup(dir);
  }
});

// ---- The single-stream fallback -------------------------------------------
//
// A big clip is fetched in pieces, and every piece is checked. When one of those checks fails the
// clip is not lost: the partial file is thrown away and the whole thing is fetched again with one
// plain request, which needs none of the range machinery that just went wrong.

/**
 * A CDN that answers the probe correctly and then mis-answers every real piece in `bad`'s shape,
 * while serving a plain GET of the whole file. `bad` receives the range that was asked for.
 */
function stubBrokenRanges(realBytes, bad) {
  const original = globalThis.fetch;
  const file = new Uint8Array(realBytes).fill(3);
  const asked = [];

  globalThis.fetch = async (url, options) => {
    const range = options?.headers?.range;
    asked.push(range ?? "whole");
    if (!range) {
      return new Response(file, { status: 200, headers: { "content-length": String(realBytes) } });
    }
    if (range === "bytes=0-0") {
      return new Response(new Uint8Array([file[0]]), {
        status: 206,
        headers: { "content-range": `bytes 0-0/${realBytes}` },
      });
    }
    return bad(range, file, realBytes);
  };

  return { asked, file, restore: () => (globalThis.fetch = original) };
}

test("a big clip whose pieces go wrong is still saved by one plain request", async () => {
  const real = 9 << 20;
  // A CDN that answers 206 with the wrong window: exactly the case that used to produce a corrupt
  // file reported as a success.
  const cdn = stubBrokenRanges(real, (range) => {
    const [, start, end] = /bytes=(\d+)-(\d+)/.exec(range).map(Number);
    return new Response(new Uint8Array(end - start + 1), {
      status: 206,
      headers: { "content-range": `bytes ${start + 1}-${end + 1}/${real}` },
    });
  });
  const { dir, filePath } = tmpFile();
  try {
    const written = await writeClipToDisk(URL, null, new AbortController().signal, filePath);
    assert.equal(written, real);
    assert.equal(fs.statSync(filePath).size, real);
    assert.ok(cdn.asked.includes("whole"), "the clip should have been refetched as one stream");
  } finally {
    cdn.restore();
    cleanup(dir);
  }
});

test("a plain fallback with a different size after a valid probe is rejected", async () => {
  const probed = 9 << 20;
  const fallback = probed + 1;
  const original = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    const range = options?.headers?.range;
    if (!range) {
      return new Response(new Uint8Array(fallback), {
        status: 200,
        headers: { "content-length": String(fallback) },
      });
    }
    if (range === "bytes=0-0") {
      return new Response(new Uint8Array(1), {
        status: 206,
        headers: { "content-range": `bytes 0-0/${probed}` },
      });
    }
    const [, start, end] = /bytes=(\d+)-(\d+)/.exec(range).map(Number);
    return new Response(new Uint8Array(end - start + 1), {
      status: 206,
      headers: { "content-range": `bytes ${start + 1}-${end + 1}/${probed}` },
    });
  };
  const { dir, filePath } = tmpFile();
  try {
    await assert.rejects(
      () => writeClipToDisk(URL, null, new AbortController().signal, filePath),
      /CDN sent .* of .* bytes for this clip/,
    );
  } finally {
    globalThis.fetch = original;
    cleanup(dir);
  }
});

test("the partial file from a failed ranged attempt is never left as the saved clip", async () => {
  const real = 9 << 20;
  // The first piece lands, the second comes back as a whole-file 200: the CDN has stopped honouring
  // `Range`, which is the one answer that justifies changing tactics. Without the discard, the writer
  // would open the file again on top of whatever the first piece had already written.
  let pieces = 0;
  const cdn = stubBrokenRanges(real, (range) => {
    pieces += 1;
    if (pieces === 1) {
      const [, start, end] = /bytes=(\d+)-(\d+)/.exec(range).map(Number);
      return new Response(new Uint8Array(end - start + 1), {
        status: 206,
        headers: { "content-range": `bytes ${start}-${end}/${real}` },
      });
    }
    return new Response(new Uint8Array(real), { status: 200, headers: { "content-length": String(real) } });
  });
  const { dir, filePath } = tmpFile();
  try {
    const written = await writeClipToDisk(URL, null, new AbortController().signal, filePath);
    assert.equal(written, real, "the file must be the whole clip, not a piece plus a stream");
    assert.equal(fs.statSync(filePath).size, real);
  } finally {
    cdn.restore();
    cleanup(dir);
  }
});

test("an error status on a byte range is not treated as a CDN that won't split", async () => {
  const real = 9 << 20;
  // A 403 on a piece means the signed url expired, not that the file can't be fetched in pieces.
  // Reading it as "won't split" throws away the pieces already landed and buys a whole-file request
  // with the same expired url, which is refused exactly the same way.
  let pieces = 0;
  const cdn = stubBrokenRanges(real, () => {
    pieces += 1;
    return new Response(null, { status: 403 });
  });
  const { dir, filePath } = tmpFile();
  try {
    await assert.rejects(
      () => writeClipToDisk(URL, null, new AbortController().signal, filePath),
      /CDN responded 403 to a byte range/,
    );
    // One probe plus one piece: no whole-file re-request was paid for.
    assert.deepEqual(
      cdn.asked.filter((r) => r === "whole"),
      [],
      "a refused range must not trigger a whole-file request",
    );
  } finally {
    cdn.restore();
    cleanup(dir);
  }
});

test("a cancelled save does not pay for a fallback request", async () => {
  // The user pressed Cancel. A second attempt would be a whole clip's worth of bytes nobody is
  // going to read, and it would keep the job's sockets busy past the point the user asked them to stop.
  const real = 9 << 20;
  let whole = 0;
  const pieces = [];
  const original = globalThis.fetch;

  globalThis.fetch = async (url, options) => {
    const range = options?.headers?.range;
    if (!range) {
      whole += 1;
      return new Response(new Uint8Array(real), { status: 200, headers: { "content-length": String(real) } });
    }
    if (range === "bytes=0-0") {
      return new Response(new Uint8Array(1), { status: 206, headers: { "content-range": `bytes 0-0/${real}` } });
    }
    // Every piece hangs, so the only way the save can end is the caller giving up on it — which is
    // what makes this a cancellation test rather than a failure test.
    return new Promise((resolve, reject) => {
      pieces.push(range);
      options.signal.addEventListener("abort", () => reject(new Error("aborted")));
    });
  };

  const { dir, filePath } = tmpFile();
  const controller = new AbortController();
  try {
    const saving = writeClipToDisk(URL, null, controller.signal, filePath);
    while (pieces.length < 2) await new Promise((resolve) => setTimeout(resolve, 5));
    controller.abort();

    await assert.rejects(() => saving, /aborted/);
    assert.equal(whole, 0, "a cancelled clip must not be refetched as one stream");
  } finally {
    globalThis.fetch = original;
    cleanup(dir);
  }
});

test("a probe whose content-range is wrong sends the clip down the single-stream path", async () => {
  // The probe is the only thing the pieces are planned from. A probe that read a size out of a
  // malformed header would plan a download from a number the CDN never stated, so a bad probe
  // answer has to mean "don't split this" rather than "here's a size".
  const original = globalThis.fetch;
  const real = 64 * 1024;
  const asked = [];
  globalThis.fetch = async (url, options) => {
    const range = options?.headers?.range;
    asked.push(range ?? "whole");
    if (range) {
      return new Response(new Uint8Array(1), { status: 206, headers: { "content-range": "bytes 0-0/*" } });
    }
    return new Response(new Uint8Array(real), { status: 200, headers: { "content-length": String(real) } });
  };
  const { dir, filePath } = tmpFile();
  try {
    assert.equal(await writeClipToDisk(URL, null, new AbortController().signal, filePath), real);
    assert.deepEqual(asked.filter((a) => a !== "whole"), ["bytes=0-0"], "no pieces should have been planned");
  } finally {
    globalThis.fetch = original;
    cleanup(dir);
  }
});

test("a probe that reports a shifted one-byte piece is not trusted as a size", async () => {
  const original = globalThis.fetch;
  const real = 32 * 1024;
  globalThis.fetch = async (url, options) => {
    if (options?.headers?.range) {
      return new Response(new Uint8Array(1), { status: 206, headers: { "content-range": "bytes 1-1/32768" } });
    }
    return new Response(new Uint8Array(real), { status: 200, headers: { "content-length": String(real) } });
  };
  const { dir, filePath } = tmpFile();
  try {
    assert.equal(await writeClipToDisk(URL, null, new AbortController().signal, filePath), real);
  } finally {
    globalThis.fetch = original;
    cleanup(dir);
  }
});

// ---- A body that isn't a file, and a body that isn't released ------------------

test("a CDN that answers with an empty body is a failure, not a zero-byte clip", async () => {
  // `saveClip` renames whatever this resolves to straight into the output folder and counts the clip
  // as saved, so an accepted empty body lands as a 0-byte .mp4 the user has to notice by hand.
  // The content-length check can't catch it: a header truthfully saying `0` is deliberately not a
  // usable expectation, and a chunked response has no header at all.
  const original = globalThis.fetch;
  for (const make of [
    () => new Response(new Uint8Array(0), { status: 200, headers: { "content-length": "0" } }),
    () => new Response(null, { status: 200 }),
  ]) {
    globalThis.fetch = async () => make();
    const { dir, filePath } = tmpFile();
    try {
      await assert.rejects(
        () => writeClipToDisk(URL, null, new AbortController().signal, filePath),
        /empty body/,
      );
    } finally {
      globalThis.fetch = original;
      cleanup(dir);
    }
  }
});

test("a response whose write fails part way through is cancelled, not abandoned", async () => {
  // When `pipeline` destroys its source — here, a disk error — it closes the generator with
  // `return()`, which runs only `finally`. A `reader.cancel()` living in the `catch` never runs, and
  // the CDN's socket stays checked out of the pool until the far end closes it.
  const original = globalThis.fetch;
  let cancelled = false;
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(4096));
      controller.enqueue(new Uint8Array(4096));
      controller.close();
    },
    cancel() {
      cancelled = true;
    },
  });
  globalThis.fetch = async () => new Response(body, { status: 200, headers: { "content-length": "8192" } });

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "badge-stream-"));
  // A directory that doesn't exist: the write stream fails on open, which is the earliest possible
  // early-close and so the surest way through the `return()` path.
  const missing = path.join(dir, "no-such-dir", "clip.mp4.part");
  try {
    await assert.rejects(() => writeClipToDisk(URL, null, new AbortController().signal, missing));
    assert.ok(cancelled, "the CDN response was never cancelled, so its socket is stranded");
  } finally {
    globalThis.fetch = original;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a pre-existing symlink at the output path cannot redirect the write", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "badge-stream-symlink-"));
  const target = path.join(dir, "target.txt");
  const filePath = path.join(dir, "clip.mp4.part");
  fs.writeFileSync(target, "safe");
  fs.symlinkSync(target, filePath);
  const original = globalThis.fetch;
  globalThis.fetch = async () => new Response(new Uint8Array([1, 2, 3, 4]), {
    status: 200,
    headers: { "content-length": "4" },
  });
  try {
    await assert.rejects(() => writeClipToDisk(URL, 4, new AbortController().signal, filePath));
    assert.equal(fs.readFileSync(target, "utf8"), "safe");
    assert.equal(fs.lstatSync(filePath).isSymbolicLink(), true);
  } finally {
    globalThis.fetch = original;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
