import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

import { handleMetadata } from "../../src/routes/clips.js";

const clipLink = (id) => `https://medal.tv/games/fps/clips/${id}`;

/**
 * Replaces globalThis.fetch so `scrapeClip`'s API call resolves with a per-clip record after
 * `delay` ms. Records the order clips *finish* in, so a test can prove the stream isn't blocked
 * behind the slowest link.
 */
function stubApi(delaysMs) {
  const original = globalThis.fetch;
  const finished = [];
  globalThis.fetch = async (href) => {
    const id = decodeURIComponent(href.split("/").pop());
    await new Promise((resolve) => setTimeout(resolve, delaysMs[id] ?? 0));
    finished.push(id);
    return new Response(
      JSON.stringify({
        contentUrl: `https://cdn.medal.tv/mediac/${id}.mp4?auth=x`,
        contentTitle: `title-${id}`,
        poster: { displayName: `user-${id}` },
        category: { categoryName: "game" },
        created: "2024-01-01T00:00:00Z",
        thumbnailUrl: "",
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };
  return { finished, restore: () => (globalThis.fetch = original) };
}

/** POSTs `{ urls }` and returns the status, headers, and the ndjson records in arrival order. */
function callMetadata(urls) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((request, response) => {
      handleMetadata(request, response).catch((error) => {
        server.close();
        reject(error);
      });
    });

    server.listen(0, "127.0.0.1", () => {
      const payload = JSON.stringify({ urls });
      const req = http.request(
        {
          host: "127.0.0.1",
          port: server.address().port,
          method: "POST",
          path: "/metadata",
          headers: { "content-type": "application/json", "content-length": Buffer.byteLength(payload), connection: "close" },
        },
        (response) => {
          let text = "";
          response.setEncoding("utf8");
          response.on("data", (chunk) => (text += chunk));
          response.on("end", () => {
            const { statusCode, headers } = response;
            server.close();
            const isNdjson = /application\/x-ndjson/.test(headers["content-type"] || "");
            const records = isNdjson
              ? text
                .split("\n")
                .filter(Boolean)
                .map((line) => JSON.parse(line))
              : [];
            resolve({ statusCode, headers, records, text });
          });
        },
      );
      req.on("error", reject);
      req.end(payload);
    });
  });
}

test("/metadata refuses a body that isn't a url list", async () => {
  const { statusCode, headers } = await callMetadata(undefined);
  assert.equal(statusCode, 400);
  assert.match(headers["content-type"], /text\/plain/);
});

test("/metadata streams one ndjson record per link, keyed by index", async () => {
  const api = stubApi({});
  try {
    const urls = [clipLink("aaa"), clipLink("bbb")];
    const { statusCode, headers, records } = await callMetadata(urls);
    assert.equal(statusCode, 200);
    assert.match(headers["content-type"], /application\/x-ndjson/);
    assert.equal(headers["x-accel-buffering"], "no");

    assert.equal(records.length, 2);
    // Every record carries its index into the urls it was sent with, plus the scraped fields.
    assert.deepEqual(records.map((r) => r.i).sort(), [0, 1]);
    for (const record of records) {
      assert.match(record.url, /^https:\/\/cdn\.medal\.tv\//);
      assert.match(record.link, /medal\.tv/);
    }
  } finally {
    api.restore();
  }
});

test("/metadata flushes fast clips before a slow one finishes", async () => {
  // The first link is slow, the second fast. If the handler still buffered every result before
  // answering (the old collect-then-sendJson behaviour) the fast clip's line couldn't arrive
  // until the slow one resolved. Streaming means the fast clip lands first even though it was
  // asked for second.
  const api = stubApi({ slowClip: 120 });
  try {
    const urls = [clipLink("slowClip"), clipLink("fastClip")];
    const { records } = await callMetadata(urls);
    assert.deepEqual(records.map((r) => r.i), [1, 0], "the fast clip should stream out first");
    assert.deepEqual(records.map((r) => r.title), ["title-fastClip", "title-slowClip"]);
  } finally {
    api.restore();
  }
});
