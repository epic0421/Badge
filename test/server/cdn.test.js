import { test } from "node:test";
import assert from "node:assert/strict";
import { listenerCount } from "node:events";

import {
  DisallowedRedirectError,
  RangeMismatchError,
  isAllowedVideoUrl,
  fetchRange,
  fetchVideo,
} from "../../src/cdn/client.js";
import { CDN_CONNECTIONS } from "../../src/config.js";

test("only https cdn.medal.tv on the default port is allowed", () => {
  assert.equal(isAllowedVideoUrl("https://cdn.medal.tv/a/b.mp4"), true);
  assert.equal(isAllowedVideoUrl("https://cdn.medal.tv/"), true);

  // Right hostname, wrong service: an explicit port is a different listener.
  assert.equal(isAllowedVideoUrl("https://cdn.medal.tv:4443/a.mp4"), false);
  assert.equal(isAllowedVideoUrl("https://cdn.medal.tv:80/a.mp4"), false);
  // Plain text is spoofable on the way to the browser.
  assert.equal(isAllowedVideoUrl("http://cdn.medal.tv/a.mp4"), false);
  // Suffix tricks.
  assert.equal(isAllowedVideoUrl("https://cdn.medal.tv.evil.test/a.mp4"), false);
  assert.equal(isAllowedVideoUrl("https://evil.test/#https://cdn.medal.tv/a.mp4"), false);
  assert.equal(isAllowedVideoUrl("https://cdn.medal.tv@evil.test/a.mp4"), false);
  assert.equal(isAllowedVideoUrl("https://user@cdn.medal.tv/a.mp4"), false);
  // And the page host, which is not where the videos are.
  assert.equal(isAllowedVideoUrl("https://medal.tv/clips/abc"), false);
  assert.equal(isAllowedVideoUrl("file:///etc/passwd"), false);
  assert.equal(isAllowedVideoUrl(""), false);
  assert.equal(isAllowedVideoUrl(null), false);
  assert.equal(isAllowedVideoUrl(undefined), false);
  assert.equal(isAllowedVideoUrl({}), false);
});

test("fetchRange leaves no abort listener behind on the caller's signal", async () => {
  const original = globalThis.fetch;
  const url = "https://cdn.medal.tv/mediac/abc.mp4?auth=x";
  // A 206 has to state the window it is serving, or the downloader refuses the piece — so the
  // stub echoes back whatever range was asked for.
  globalThis.fetch = async (url, options) => {
    const [start, end] = /bytes=(\d+)-(\d+)/.exec(options.headers.range).slice(1).map(Number);
    const bytes = new Uint8Array(end - start + 1);
    return new Response(bytes, {
      status: 206,
      headers: { "content-range": `bytes ${start}-${end}/${end + 1}` },
    });
  };

  // One signal for a whole batch is what the job's cancel button is. A save opens hundreds of
  // ranged requests against it, so a listener kept per piece means the job retains one for every
  // piece it has ever fetched — and an AbortSignal never warns about that the way an EventEmitter
  // would, so it grows silently.
  const controller = new AbortController();
  try {
    for (let i = 0; i < 25; i++) {
      await fetchRange(url, i * 10, i * 10 + 9, controller.signal);
    }
    assert.equal(listenerCount(controller.signal, "abort"), 0, "every piece should detach its handler");
  } finally {
    globalThis.fetch = original;
  }
});

test("a range response that arrives after cancellation is refused", async () => {
  const original = globalThis.fetch;
  const controller = new AbortController();
  globalThis.fetch = async () => {
    controller.abort();
    return new Response(new Uint8Array([1, 2, 3, 4]), {
      status: 206,
      headers: { "content-range": "bytes 0-3/4" },
    });
  };
  try {
    await assert.rejects(fetchRange("https://cdn.medal.tv/a.mp4", 0, 3, controller.signal), /aborted/);
  } finally {
    globalThis.fetch = original;
  }
});

test("a piece cancelled while queued for a socket never fetches", async () => {
  const original = globalThis.fetch;
  const url = "https://cdn.medal.tv/mediac/abc.mp4";
  let asked = 0;
  let releaseHolders;
  const held = new Promise((resolve) => {
    releaseHolders = resolve;
  });

  // Every holder hangs, so the pool is genuinely full and the ninth request is genuinely queued.
  globalThis.fetch = async (url, options) => {
    asked += 1;
    const [start, end] = /bytes=(\d+)-(\d+)/.exec(options.headers.range).slice(1).map(Number);
    await held;
    return new Response(new Uint8Array(end - start + 1), {
      status: 206,
      headers: { "content-range": `bytes ${start}-${end}/${end + 1}` },
    });
  };

  try {
    const holders = Array.from({ length: CDN_CONNECTIONS }, () => fetchRange(url, 0, 9, new AbortController().signal));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(asked, CDN_CONNECTIONS, "the pool should be full");

    const queued = fetchRange(url, 0, 9, new AbortController().signal);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(asked, CDN_CONNECTIONS, "a queued piece must not fetch before it has a slot");

    const cancelled = new AbortController();
    const refused = fetchRange(url, 0, 9, cancelled.signal);
    cancelled.abort();
    await assert.rejects(refused, /aborted/);
    assert.equal(asked, CDN_CONNECTIONS, "cancelling should have taken the piece out of the queue");

    // The pool still works for everyone else, and the piece that was queued before the cancelled
    // one still gets its slot.
    releaseHolders();
    await Promise.all(holders);
    await queued;
    assert.equal(asked, CDN_CONNECTIONS + 1);
  } finally {
    globalThis.fetch = original;
  }
});

// `redirect: "manual"` hands back every hop as a live response. A hop we decline to read — because
// we're following it, or refusing it — still owns a connection until its body is settled, so a
// five-hop chain used to park five sockets, and the CDN pool is the whole budget the next clip is
// waiting on.
test("every redirect hop is released, whether it's followed or refused", async () => {
  const original = globalThis.fetch;
  const hops = [
    { status: 302, location: "https://cdn.medal.tv/a.mp4" },
    { status: 301, location: "https://cdn.medal.tv/b.mp4" },
  ];
  const bodies = [];

  globalThis.fetch = async (url) => {
    const hop = hops.shift();
    const body = new ReadableStream({ cancel: () => bodies.push("cancelled") });
    if (hop) {
      // A 3xx with a body is unusual but legal, and it's the one that leaks.
      return new Response(body, { status: hop.status, headers: { location: hop.location } });
    }
    return new Response(new Uint8Array([1]), { status: 206, headers: { "content-range": "bytes 0-0/2" } });
  };

  let response;
  try {
    response = await fetchVideo("https://cdn.medal.tv/start.mp4", undefined, new AbortController().signal);
    assert.equal(response.status, 206);
    assert.deepEqual(bodies, ["cancelled", "cancelled"], "both hops gave their socket back");
  } finally {
    await response?.body?.cancel().catch(() => {});
    globalThis.fetch = original;
  }
});

test("a refused off-host hop releases its body before the error is thrown", async () => {
  const original = globalThis.fetch;
  let cancelled = false;
  globalThis.fetch = async () =>
    new Response(new ReadableStream({ cancel: () => (cancelled = true) }), {
      status: 302,
      headers: { location: "https://evil.test/clip.mp4" },
    });
  try {
    await assert.rejects(() => fetchVideo("https://cdn.medal.tv/a.mp4", undefined, new AbortController().signal), DisallowedRedirectError);
    assert.equal(cancelled, true, "the hop's socket is released even on the refusal path");
  } finally {
    globalThis.fetch = original;
  }
});

test("a pending redirect body cancel does not hold fetchVideo open after abort", async () => {
  const original = globalThis.fetch;
  const controller = new AbortController();
  let cancelCalled = false;
  globalThis.fetch = async () => new Response(
    new ReadableStream({
      cancel: () => {
        cancelCalled = true;
        return new Promise(() => {});
      },
    }),
    { status: 302, headers: { location: "https://cdn.medal.tv/next.mp4" } },
  );
  try {
    const pending = fetchVideo("https://cdn.medal.tv/a.mp4", undefined, controller.signal);
    for (let i = 0; i < 100 && !cancelCalled; i += 1) await new Promise((resolve) => setImmediate(resolve));
    assert.equal(cancelCalled, true, "the redirect body cancellation should have started");
    controller.abort();
    await assert.rejects(pending, /aborted/);
  } finally {
    controller.abort();
    globalThis.fetch = original;
  }
});

test("fetchRange releases a refused range's body", async () => {
  const original = globalThis.fetch;
  let cancelled = false;
  globalThis.fetch = async () =>
    new Response(new ReadableStream({ cancel: () => (cancelled = true) }), { status: 200 });
  try {
    // A CDN that ignores Range answers 200; `fetchRange` reports that as "this file won't split".
    assert.equal(await fetchRange("https://cdn.medal.tv/a.mp4", 0, 9, new AbortController().signal), null);
    assert.equal(cancelled, true);
  } finally {
    globalThis.fetch = original;
  }
});

// ---- Range integrity -------------------------------------------------------
//
// Every test below is a way a CDN can answer a byte range wrongly and, before the checks existed,
// have the result renamed into place and reported to the user as a saved clip. The dangerous ones
// are the cases that *look* fine: a piece whose window is shifted still arrives with the right
// number of bytes, so the byte-count check the writer does passes and the file is simply stitched
// together out of order.

/** A `fetch` that answers every range with `headers` and `body`, echoing nothing it wasn't told to. */
function stubRange({ status = 206, headers = {}, body = new Uint8Array(10) }) {
  const original = globalThis.fetch;
  globalThis.fetch = async () => new Response(body, { status, headers });
  return { restore: () => (globalThis.fetch = original) };
}

const rangeUrl = "https://cdn.medal.tv/mediac/range.mp4?auth=x";

/** Runs `fetchRange` for bytes 10-19 of a 100-byte file against the given stub. */
async function fetchPiece(stub) {
  try {
    return await fetchRange(rangeUrl, 10, 19, new AbortController().signal, { total: 100 });
  } finally {
    stub.restore();
  }
}

test("a 206 with no content-range header is refused", async () => {
  const stub = stubRange({ headers: { "content-length": "10" }, body: new Uint8Array(10) });
  await assert.rejects(() => fetchPiece(stub), RangeMismatchError);
});

test("a malformed content-range is refused", async () => {
  for (const header of [
    "bytes 10-19/*", // a total the CDN won't state
    "bytes */100", // the 416 form, which never belongs on a 206
    "items 10-19/100", // not bytes
    "bytes 10-19", // no total
    "bytes 10 - 19/100", // spaces the spec doesn't allow
    "",
  ]) {
    const stub = stubRange({ headers: { "content-range": header }, body: new Uint8Array(10) });
    await assert.rejects(() => fetchPiece(stub), RangeMismatchError, `"${header}" must not be accepted`);
  }
});

test("a piece whose window is shifted is refused even though its length is right", async () => {
  // The one that produces a corrupt-but-successful file. Bytes 11-20 are exactly 10 bytes, so the
  // writer's byte count is satisfied; only the header says they're the wrong ten.
  const stub = stubRange({ headers: { "content-range": "bytes 11-20/100" }, body: new Uint8Array(10) });
  await assert.rejects(() => fetchPiece(stub), /starts at 11/);
});

test("a piece that stops short of the window is refused", async () => {
  const stub = stubRange({ headers: { "content-range": "bytes 10-18/100" }, body: new Uint8Array(9) });
  await assert.rejects(() => fetchPiece(stub), /stops at 18/);
});

test("a piece whose stated total moved is refused", async () => {
  // The file changed length under us, so every remaining piece boundary is now wrong.
  const stub = stubRange({ headers: { "content-range": "bytes 10-19/96" }, body: new Uint8Array(10) });
  await assert.rejects(() => fetchPiece(stub), /planned as 100 bytes but .* says 96/);
});

test("a range the CDN answered with the whole file is refused", async () => {
  const stub = stubRange({ headers: { "content-range": "bytes 0-99/100" }, body: new Uint8Array(100) });
  await assert.rejects(() => fetchPiece(stub), RangeMismatchError);
});

test("a 206 whose body is shorter than the window it claims is refused", async () => {
  // The header is fine; the CDN just gave up a megabyte in. Stitching a short piece into the
  // middle of a file moves every later piece up, which is a corrupt clip that counts as complete.
  const stub = stubRange({
    headers: { "content-range": "bytes 10-19/100", "content-length": "10" },
    body: new Uint8Array(4),
  });
  await assert.rejects(() => fetchPiece(stub), /sent 4 of the 10 bytes asked for/);
});

test("a 206 whose body is longer than the window it claims is refused", async () => {
  const stub = stubRange({
    headers: { "content-range": "bytes 10-19/100", "content-length": "10" },
    body: new Uint8Array(16),
  });
  await assert.rejects(() => fetchPiece(stub), /sent 16 bytes for a 10-byte piece/);
});

test("a content-length that disagrees with the window is refused before a byte is read", async () => {
  const stub = stubRange({
    headers: { "content-range": "bytes 10-19/100", "content-length": "4096" },
    body: new Uint8Array(10),
  });
  await assert.rejects(() => fetchPiece(stub), /stated 4096/);
});

test("a 206 with no body is refused rather than read as a refusal to split", async () => {
  // `null` from fetchRange means "this file won't split", which sends the clip down the
  // single-stream path. A CDN that says 206 and sends nothing is a broken answer, not that.
  const stub = stubRange({ headers: { "content-range": "bytes 10-19/100" }, body: null });
  await assert.rejects(() => fetchPiece(stub), /carried no body/);
});

test("a 416 is an error, not a 'this file won't split' answer", async () => {
  // 416 means the range is outside the file. Read as "won't split" it would let a download be
  // planned from a size the CDN has just told us it doesn't have.
  const stub = stubRange({ status: 416, headers: { "content-range": "bytes */100" }, body: null });
  await assert.rejects(() => fetchPiece(stub), /416/);
});

test("a CDN that ignores Range is still reported as a refusal to split", async () => {
  // The one non-206 that must keep answering `null`: it's the normal way a server says "no
  // byte ranges here", and the single-stream path handles it.
  const stub = stubRange({ status: 200, headers: { "content-length": "100" }, body: new Uint8Array(100) });
  assert.equal(await fetchPiece(stub), null);
});

test("the last piece of a file is accepted at its short window", async () => {
  // 90-99 of 100 is a full piece, but 95-99 is the normal shape of a file that doesn't divide
  // evenly, and rejecting that would fail every multipart download.
  const original = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response(new Uint8Array(5), { status: 206, headers: { "content-range": "bytes 95-99/100" } });
  try {
    assert.equal((await fetchRange(rangeUrl, 95, 99, new AbortController().signal, { total: 100 })).length, 5);
  } finally {
    globalThis.fetch = original;
  }
});

test("a piece is accepted when the caller has no expected total to check against", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response(new Uint8Array(10), { status: 206, headers: { "content-range": "bytes 10-19/100" } });
  try {
    assert.equal((await fetchRange(rangeUrl, 10, 19, new AbortController().signal)).length, 10);
  } finally {
    globalThis.fetch = original;
  }
});
