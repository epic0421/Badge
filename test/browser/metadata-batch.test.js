import { test } from "node:test";
import assert from "node:assert/strict";

import { fetchClipInfo, MAX_LINKS_PER_REQUEST } from "../../public/js/app/metadata.js";

// The server answers the first 500 links in a request and drops the rest without saying so. A
// paste bigger than that used to lose its tail silently — every clip after the 500th simply never
// appeared, with nothing in the status line to suggest otherwise.

const link = (id) => `https://medal.tv/clips/${id}`;
const idOf = (url) => url.split("/").pop();

/**
 * Installs a fake `/metadata` that answers each batch with one record per url, in reverse order so
 * a test can prove the caller re-sorts by index rather than trusting arrival order.
 */
function stubMetadata({ onBatch } = {}) {
  const batches = [];
  const previous = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    const body = JSON.parse(options.body);
    batches.push(body.urls);
    onBatch?.(body.urls);
    const lines = body.urls
      .slice()
      .reverse()
      .map((u, n) => JSON.stringify({ i: body.urls.length - 1 - n, link: u, url: `https://cdn.medal.tv/${idOf(u)}.mp4` }));
    return new Response(`${lines.join("\n")}\n`, { status: 200, headers: { "content-type": "application/x-ndjson" } });
  };
  return { batches, restore: () => (globalThis.fetch = previous) };
}

test("a paste within the cap is one request", async () => {
  const links = Array.from({ length: 10 }, (_, n) => link(`c${n}`));
  const fetcher = stubMetadata();
  try {
    const results = await fetchClipInfo(links);
    assert.equal(fetcher.batches.length, 1);
    assert.deepEqual(results.map((r) => idOf(r.link)), links.map(idOf), "paste order is preserved");
  } finally {
    fetcher.restore();
  }
});

test("a paste past the cap is split, and nothing is dropped", async () => {
  const count = MAX_LINKS_PER_REQUEST + 137;
  const links = Array.from({ length: count }, (_, n) => link(`c${n}`));
  const fetcher = stubMetadata();
  try {
    const results = await fetchClipInfo(links);
    assert.deepEqual(fetcher.batches.map((b) => b.length), [MAX_LINKS_PER_REQUEST, 137]);
    assert.equal(results.length, count, "the tail survives");
    assert.deepEqual(results.map((r) => idOf(r.link)), links.map(idOf), "and in the order it was pasted");
  } finally {
    fetcher.restore();
  }
});

test("a batch whose stream dies leaves only its own links missing", async () => {
  // The first batch answers, the second dies mid-stream. The first batch's clips must still land.
  const links = Array.from({ length: MAX_LINKS_PER_REQUEST + 5 }, (_, n) => link(`c${n}`));
  const previous = globalThis.fetch;
  let call = 0;
  globalThis.fetch = async (_url, options = {}) => {
    call += 1;
    const body = JSON.parse(options.body);
    if (call === 1) {
      const lines = body.urls.map((u, i) => JSON.stringify({ i, link: u, url: `https://cdn.medal.tv/${idOf(u)}.mp4` }));
      return new Response(`${lines.join("\n")}\n`, { status: 200, headers: { "content-type": "application/x-ndjson" } });
    }
    async function* body2() {
      yield new TextEncoder().encode(`${JSON.stringify({ i: 0, link: body.urls[0], url: "https://cdn.medal.tv/c500.mp4" })}\n`);
      throw new Error("connection reset");
    }
    return new Response(body2(), { status: 200, headers: { "content-type": "application/x-ndjson" } });
  };
  try {
    const results = await fetchClipInfo(links);
    assert.equal(results.length, MAX_LINKS_PER_REQUEST + 1, "the whole first batch, plus the one line that made it");
    assert.equal(idOf(results.at(-1).link), "c500");
  } finally {
    globalThis.fetch = previous;
  }
});

test("a cancelled fetch stops before the next batch", async () => {
  const links = Array.from({ length: MAX_LINKS_PER_REQUEST + 5 }, (_, n) => link(`c${n}`));
  const controller = new AbortController();
  const fetcher = stubMetadata({ onBatch: () => controller.abort() });
  try {
    const results = await fetchClipInfo(links, { signal: controller.signal });
    assert.equal(fetcher.batches.length, 1, "the second batch is never asked for");
    assert.equal(results.length, MAX_LINKS_PER_REQUEST, "what did arrive is still returned");
  } finally {
    fetcher.restore();
  }
});

test("a refused request is reported rather than swallowed", async () => {
  const previous = globalThis.fetch;
  globalThis.fetch = async () => new Response("too many links", { status: 400, headers: { "content-type": "text/plain" } });
  try {
    await assert.rejects(() => fetchClipInfo([link("abc")]), /too many links/);
  } finally {
    globalThis.fetch = previous;
  }
});
