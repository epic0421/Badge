import { test } from "node:test";
import assert from "node:assert/strict";

import { startProfileFetch, watchRunningProfile } from "../../public/js/app/profile.js";

/** An NDJSON Response whose body is `lines`, delivered in one chunk. */
const ndjsonResponse = (lines, status = 200) =>
  new Response(lines.map((line) => `${JSON.stringify(line)}\n`).join(""), {
    status,
    headers: { "content-type": "application/x-ndjson" },
  });

function stubFetch(routes) {
  const previous = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    const method = (options.method || "get").toUpperCase();
    const handler = routes[`${method} ${url}`] ?? routes[method];
    if (typeof handler === "function") return handler({ url, options });
    if (handler) return handler;
    throw new Error(`unexpected fetch: ${method} ${url}`);
  };
  return () => (globalThis.fetch = previous);
}

// The ownership question main.js has to answer — "is this scrape mine to stop?" — turns entirely on
// the `joined` value these two entry points report. A `POST` is told the answer; a bare `GET` is
// not, because the server cannot tell a reload from a second tab. If the `GET` path reported
// `joined: false` rather than nothing at all, main.js would read the silence as "you started this"
// and a second tab's Clear button would cancel the first tab's read.

test("a POST that started the scrape is told so", async () => {
  const restore = stubFetch({
    POST: ndjsonResponse([{ status: "snapshot", job: "j1", state: "running", count: 0, joined: false }]),
  });
  try {
    const ready = await startProfileFetch("https://medal.tv/u/name").ready;
    assert.equal(ready.joined, false);
  } finally {
    restore();
  }
});

test("a POST that joined an existing scrape is told so", async () => {
  const restore = stubFetch({
    POST: ndjsonResponse([{ status: "snapshot", job: "j1", state: "running", count: 4, joined: true }]),
  });
  try {
    const ready = await startProfileFetch("https://medal.tv/u/name").ready;
    assert.equal(ready.joined, true);
  } finally {
    restore();
  }
});

test("a bare GET reports no `joined` at all, rather than a misleading false", async () => {
  const restore = stubFetch({
    GET: ndjsonResponse([{ status: "snapshot", job: "j1", state: "running", count: 4 }]),
  });
  try {
    const ready = await watchRunningProfile().ready;
    assert.equal(ready.status, "attached");
    // `undefined`, not `false`: main.js treats a definite `false` as the server's answer that this
    // page started the scrape, and only falls back to the tab's own claim when it wasn't told.
    assert.equal(ready.joined, undefined, "the server's silence must survive as silence");
  } finally {
    restore();
  }
});
