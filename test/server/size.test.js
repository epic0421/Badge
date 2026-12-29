import { test } from "node:test";
import assert from "node:assert/strict";

import { probeSize } from "../../src/cdn/size.js";
import { CDN_CONNECTIONS } from "../../src/config.js";

const CDN = "https://cdn.medal.tv/mediac/abc.mp4";

/** Answers every probe with `make()` and records the Range header each one asked for. */
function stubCdn(make) {
  const original = globalThis.fetch;
  const asked = [];
  globalThis.fetch = async (url, init) => {
    asked.push(init?.headers?.range);
    return make(init);
  };
  return { asked, restore: () => (globalThis.fetch = original) };
}

test("a probe reads the size from the content-range header", async () => {
  const cdn = stubCdn((init) => {
    assert.equal(init.headers.range, "bytes=0-0");
    return new Response(null, { status: 206, headers: { "content-range": "bytes 0-0/43637588" } });
  });
  try {
    assert.equal(await probeSize(CDN), 43637588);
  } finally {
    cdn.restore();
  }
});

test("a probe rejects a shifted content-range instead of trusting its total", async () => {
  const cdn = stubCdn(() => new Response(new Uint8Array(1), {
    status: 206,
    headers: { "content-range": "bytes 1-1/100" },
  }));
  try {
    assert.equal(await probeSize(CDN), null);
    assert.equal(cdn.asked.length, 1, "a malformed range is not a retryable size answer");
  } finally {
    cdn.restore();
  }
});

test("a probe falls back to content-length when the CDN ignores the range", async () => {
  const cdn = stubCdn(() => new Response(null, { status: 200, headers: { "content-length": "1234" } }));
  try {
    assert.equal(await probeSize(CDN), 1234);
  } finally {
    cdn.restore();
  }
});

test("a probe rejects unsafe content-length values", async () => {
  for (const header of ["9007199254740992", "9".repeat(400)]) {
    const cdn = stubCdn(() => new Response(null, { status: 200, headers: { "content-length": header } }));
    try {
      assert.equal(await probeSize(CDN), null, `${header.slice(0, 20)} must not become a settled size`);
    } finally {
      cdn.restore();
    }
  }
});

test("a probe refuses to follow a redirect off the CDN host", async () => {
  // The old probe used `redirect: "follow"`, so a CDN that bounced us to another host read the
  // size from that host's headers — a host we'd refuse to download the clip from.
  const cdn = stubCdn(() => new Response(null, { status: 302, headers: { location: "https://evil.test/clip.mp4" } }));
  try {
    assert.equal(await probeSize(CDN), null, "a refused redirect says nothing about the size");
    assert.equal(cdn.asked.length, 3, "a refused redirect is retried, then reported as unknown");
  } finally {
    cdn.restore();
  }
});

// The bug these cases pin: a size is written into the stored grid and marks the clip settled, so the
// next pass never asks again. Reading a size off a response that isn't the file — a 403 page a few
// hundred bytes long, a 404 for an expired signed link — permanently shortens the queue's
// total, and there's nothing left to retry it.
test("a 403 is not read as the size of its error page", async () => {
  const cdn = stubCdn(() => new Response("Access Denied", { status: 403, headers: { "content-length": "13" } }));
  try {
    assert.equal(await probeSize(CDN), null);
  } finally {
    cdn.restore();
  }
});

test("a 404 is not read as a size, and isn't retried", async () => {
  // A missing object is permanent for this url: the signature has expired or the file is gone, and
  // two more one-byte requests won't change that.
  const cdn = stubCdn(() => new Response("Not Found", { status: 404, headers: { "content-length": "9" } }));
  try {
    assert.equal(await probeSize(CDN), null);
    assert.equal(cdn.asked.length, 1, "a permanent no is answered once");
  } finally {
    cdn.restore();
  }
});

test("a 204 with no body is not a size", async () => {
  const cdn = stubCdn(() => new Response(null, { status: 204 }));
  try {
    assert.equal(await probeSize(CDN), null);
  } finally {
    cdn.restore();
  }
});

test("a 500 is retried, then reported as unknown", async () => {
  const cdn = stubCdn(() => new Response("boom", { status: 500, headers: { "content-length": "4" } }));
  try {
    assert.equal(await probeSize(CDN), null);
    assert.equal(cdn.asked.length, 3, "a transient failure gets the full retry budget");
  } finally {
    cdn.restore();
  }
});

test("a 206 that states no content-range is unknown, and isn't asked twice", async () => {
  // A CDN that answers the range but won't say the total is misbehaving, not a file with no length —
  // so it must not be settled at 0. But whether it echoes `content-range` is a property of how that
  // CDN answers, so a second attempt buys the same headers and nothing else.
  const cdn = stubCdn(() => new Response(new Uint8Array(1), { status: 206 }));
  try {
    assert.equal(await probeSize(CDN), null);
    assert.equal(cdn.asked.length, 1);
  } finally {
    cdn.restore();
  }
});

test("a 200 that states no content-length is reported as unknown", async () => {
  const cdn = stubCdn(() => new Response(null, { status: 200 }));
  try {
    assert.equal(await probeSize(CDN), null);
    assert.equal(cdn.asked.length, 1, "and not asked twice either");
  } finally {
    cdn.restore();
  }
});

test("a CDN that says the file is empty answers 0, and settles it", async () => {
  // Distinct from the cases above: the CDN answered *with the file* and the file is nothing. That's
  // a settled answer, and the caller has to be able to tell it from "nobody said".
  const cdn = stubCdn(() => new Response(null, { status: 200, headers: { "content-length": "0" } }));
  try {
    assert.equal(await probeSize(CDN), 0);
  } finally {
    cdn.restore();
  }
});

test("a probe that succeeds after a transient failure reports the size", async () => {
  let calls = 0;
  const cdn = stubCdn(() => {
    calls += 1;
    if (calls === 1) return new Response("boom", { status: 503 });
    return new Response(null, { status: 206, headers: { "content-range": "bytes 0-0/77" } });
  });
  try {
    assert.equal(await probeSize(CDN), 77);
    assert.equal(calls, 2);
  } finally {
    cdn.restore();
  }
});

test("size probes share the CDN socket ceiling", async () => {
  const original = globalThis.fetch;
  let active = 0;
  let maximum = 0;
  globalThis.fetch = async () => {
    active += 1;
    maximum = Math.max(maximum, active);
    await new Promise((resolve) => setTimeout(resolve, 20));
    active -= 1;
    return new Response(null, { status: 206, headers: { "content-range": "bytes 0-0/100" } });
  };
  try {
    await Promise.all(Array.from({ length: CDN_CONNECTIONS + 1 }, () => probeSize(CDN)));
    assert.equal(maximum, CDN_CONNECTIONS, "probes must wait for a shared CDN slot");
  } finally {
    globalThis.fetch = original;
  }
});

test("a probe cancelled before it starts pays for nothing", async () => {
  const cdn = stubCdn(() => {
    throw new TypeError("fetch failed");
  });
  const controller = new AbortController();
  controller.abort();
  try {
    assert.equal(await probeSize(CDN, controller.signal), null);
    assert.equal(cdn.asked.length, 0, "an aborted caller pays for nothing, and doesn't sit through the backoff");
  } finally {
    cdn.restore();
  }
});
