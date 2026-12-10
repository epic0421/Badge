import { test } from "node:test";
import assert from "node:assert/strict";

import { probeSize } from "../../src/cdn/size.js";

const CDN = "https://cdn.medal.tv/mediac/abc.mp4";

test("a probe reads the size from the content-range header", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    assert.equal(init.headers.range, "bytes=0-0");
    return new Response(null, { status: 206, headers: { "content-range": "bytes 0-0/43637588" } });
  };
  try {
    assert.equal(await probeSize(CDN), 43637588);
  } finally {
    globalThis.fetch = original;
  }
});

test("a probe falls back to content-length when the CDN ignores the range", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async () => new Response(null, { status: 200, headers: { "content-length": "1234" } });
  try {
    assert.equal(await probeSize(CDN), 1234);
  } finally {
    globalThis.fetch = original;
  }
});

test("a probe refuses to follow a redirect off the CDN host", async () => {
  // The old probe used `redirect: "follow"`, so a CDN that bounced us to another host read the
  // size from that host's headers — a host we'd refuse to download the clip from.
  const original = globalThis.fetch;
  let asked = 0;
  globalThis.fetch = async () => {
    asked += 1;
    return new Response(null, { status: 302, headers: { location: "https://evil.test/clip.mp4" } });
  };
  try {
    assert.equal(await probeSize(CDN), 0);
    assert.equal(asked, 3, "a refused redirect is retried, then reported as unknown");
  } finally {
    globalThis.fetch = original;
  }
});
