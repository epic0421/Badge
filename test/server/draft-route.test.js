import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

import { createRoutes } from "../../src/router.js";
import { createQueueHandler } from "../../src/routes/queue.js";
import { createQueueStore } from "../../src/queue/store.js";
import { MAX_DRAFT_BYTES, getDraft, resetDraft, handleDraft, handleDraftStatus } from "../../src/routes/draft.js";
import { checkAccess } from "../../src/http/access.js";
import { sendError } from "../../src/http/helpers.js";

// The draft is the links box's text, held by the server so a reload or a second tab finds it. These
// tests cover the contract the page relies on: a round trip, the size cap that refuses rather than
// truncates, and the fact that a new instance holds nothing — which is what "a restart empties the
// draft" means.
//
// Like queue-route.test.js, this file imports router.js and the handlers by name, so a typo in
// either leaves the suite red rather than green-with-a-server-that-won't-boot.

/**
 * A server whose only real routes are `/draft` and /queue, behind the same access gate
 * server.js runs — so a cross-site `PUT` is refused by the pipeline a browser actually hits.
 */
async function startServer() {
  const routes = createRoutes({
    handleAdd: notReached,
    handleAddStatus: notReached,
    handleAddCancel: notReached,
    handleDownload: notReached,
    handleDownloadStatus: notReached,
    handleDownloadCancel: notReached,
    handleDraft,
    handleDraftStatus,
    handleQueue: createQueueHandler({ store: createQueueStore() }),
    handleHealth: notReached,
    serveStatic: notReached,
  });

  const server = http.createServer(async (request, response) => {
    const access = checkAccess(request);
    if (!access.ok) return sendError(response, access.status, access.message);
    const url = new URL(request.url, "http://localhost");
    await routes.dispatch(request, response, url);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;

  /** One request, with the headers a same-origin browser page would send. */
  const call = async (method, path, body, headers = {}) => {
    const payload = body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body);
    const response = await new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port,
          method,
          path,
          headers: {
            host: `127.0.0.1:${port}`,
            origin: `http://127.0.0.1:${port}`,
            ...(payload === undefined ? {} : { "content-type": "application/json" }),
            ...headers,
          },
        },
        resolve,
      );
      req.on("error", reject);
      if (payload !== undefined) req.write(payload);
      req.end();
    });
    const text = await new Promise((resolve) => {
      let acc = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => (acc += chunk));
      response.on("end", () => resolve(acc));
    });
    return { status: response.statusCode, headers: response.headers, json: text.startsWith("{") ? JSON.parse(text) : null, text };
  };

  return { port, call, close: () => new Promise((resolve) => server.close(resolve)) };
}

function notReached() {
  throw new Error("route reached that this test didn't wire up");
}

test("a fresh instance has an empty draft", async () => {
  resetDraft();
  const server = await startServer();
  try {
    const first = await server.call("GET", "/draft");
    assert.equal(first.status, 200);
    assert.deepEqual(first.json, { text: "" });
    assert.equal(first.headers["cache-control"], "no-store", "a draft is never a cacheable thing");
  } finally {
    await server.close();
  }
});

test("a draft round-trips", async () => {
  resetDraft();
  const server = await startServer();
  try {
    const text = "https://medal.tv/u/someone\nhttps://medal.tv/clips/abc123/goal";
    const written = await server.call("PUT", "/draft", { text });
    assert.equal(written.status, 200);
    assert.equal(written.json.ok, true);
    assert.equal(written.json.bytes, Buffer.byteLength(text), "the caller is told how much was stored");

    const back = await server.call("GET", "/draft");
    assert.equal(back.json.text, text);
  } finally {
    await server.close();
  }
});

test("the last write wins", async () => {
  // Two tabs typing at once is last-write-wins, and the server is the part that says so plainly: it
  // has no version, no merge, and no way to tell one tab from another. The page is what keeps that
  // from being a surprise (see `adoptDraft` in public/js/app/draft.js).
  resetDraft();
  const server = await startServer();
  try {
    await server.call("PUT", "/draft", { text: "first" });
    await server.call("PUT", "/draft", { text: "second" });
    assert.equal((await server.call("GET", "/draft")).json.text, "second");
  } finally {
    await server.close();
  }
});

test("an empty text clears the draft", async () => {
  // "Clear text" is a write of "", not a DELETE — one fewer method for the same one string.
  resetDraft();
  const server = await startServer();
  try {
    await server.call("PUT", "/draft", { text: "https://medal.tv/clips/abc" });
    await server.call("PUT", "/draft", { text: "" });
    assert.equal((await server.call("GET", "/draft")).json.text, "");
  } finally {
    await server.close();
  }
});

test("a body that isn't {text: string} is refused", async () => {
  resetDraft();
  const server = await startServer();
  try {
    for (const body of [{}, { text: 7 }, { text: null }, { links: [] }, "just a string", []]) {
      const response = await server.call("PUT", "/draft", body);
      assert.equal(response.status, 400, `${JSON.stringify(body)} must be refused`);
    }
    assert.equal((await server.call("GET", "/draft")).json.text, "", "and none of them changed anything");
  } finally {
    await server.close();
  }
});

test("a draft over the cap is refused with a number in the message", async () => {
  // Refused rather than truncated: half a paste is worse than none, because the user can't tell which
  // half they lost.
  resetDraft();
  const server = await startServer();
  try {
    const tooBig = "x".repeat(MAX_DRAFT_BYTES + 1);
    const response = await server.call("PUT", "/draft", { text: tooBig });
    assert.equal(response.status, 413);
    assert.match(response.text, /too much text to remember/);
    assert.match(response.text, /1,000,000/, "the limit is named, so the user knows how much to cut");
    assert.equal((await server.call("GET", "/draft")).json.text, "", "the oversized write stored nothing");
  } finally {
    await server.close();
  }
});

test("a draft at exactly the cap is accepted", async () => {
  resetDraft();
  const server = await startServer();
  try {
    const response = await server.call("PUT", "/draft", { text: "x".repeat(MAX_DRAFT_BYTES) });
    assert.equal(response.status, 200);
    assert.equal((await server.call("GET", "/draft")).json.text.length, MAX_DRAFT_BYTES);
  } finally {
    await server.close();
  }
});

test("the cap is in bytes, not characters", async () => {
  // A CJK paste is three bytes a character on the wire, and the cap exists to bound memory. Counting
  // characters would let a third of a megabyte of real text through as "under the limit".
  resetDraft();
  const server = await startServer();
  try {
    const chars = Math.floor(MAX_DRAFT_BYTES / 3) + 1;
    const response = await server.call("PUT", "/draft", { text: "\u4e2d".repeat(chars) });
    assert.equal(response.status, 413, `${chars} CJK characters is over the byte cap`);
  } finally {
    await server.close();
  }
});

test("a draft at the cap that JSON-escapes past it is still accepted", async () => {
  // The cap is on the text, but the body is `{"text":"…"}` and escaping grows it: a newline is two
  // bytes on the wire, a control character six. A box of a million newlines is exactly at the text cap
  // yet arrives as a body of over two million bytes — and the transport guard must let all of that
  // through so the semantic check, not the transport, is what decides. Before the wire cap was widened,
  // this got the generic "body too large" instead of a stored draft.
  resetDraft();
  const server = await startServer();
  try {
    const response = await server.call("PUT", "/draft", { text: "\n".repeat(MAX_DRAFT_BYTES) });
    assert.equal(response.status, 200, "a text at the cap is accepted however much it escapes to");
    assert.equal((await server.call("GET", "/draft")).json.text.length, MAX_DRAFT_BYTES);
  } finally {
    await server.close();
  }
});

test("a cross-site page cannot write the draft", async () => {
  // `PUT` is an unsafe method, so the gate's origin check applies; and because the gate now demands
  // JSON for a PUT too, a cross-site form post can't be made to look like one either.
  resetDraft();
  const server = await startServer();
  try {
    const response = await new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port: server.port,
          method: "PUT",
          path: "/draft",
          headers: { host: `127.0.0.1:${server.port}`, origin: "http://evil.test", "content-type": "application/json" },
        },
        resolve,
      );
      req.on("error", reject);
      req.end(JSON.stringify({ text: "pwned" }));
    });
    response.resume();
    await new Promise((resolve) => response.on("end", resolve));
    assert.ok(response.statusCode >= 400 && response.statusCode < 500, "refused, not applied");
    assert.equal(getDraft(), "", "the refused write left nothing behind");
  } finally {
    await server.close();
  }
});

test("clearing the queue leaves the draft alone", async () => {
  // Two different buttons, two different things. "Clear queue" empties the queue and leaves the done
  // list; only "Clear text" touches the box.
  resetDraft();
  const server = await startServer();
  try {
    await server.call("PUT", "/draft", { text: "https://medal.tv/u/someone" });
    await server.call("POST", "/queue", { op: "add", clips: [{ link: "https://medal.tv/clips/abc" }] });

    const cleared = await server.call("DELETE", "/queue");
    assert.deepEqual(cleared.json, { clips: [], done: [] });
    assert.equal((await server.call("GET", "/draft")).json.text, "https://medal.tv/u/someone");
  } finally {
    await server.close();
  }
});

test("two servers in one process share the one draft", async () => {
  // There is exactly one draft per process, which is the same rule the queue follows: whoever can
  // reach a port is the same person. Pinned because it's the property that makes a second tab work
  // without anything being copied between them — and the property a restart takes away.
  resetDraft();
  const first = await startServer();
  const second = await startServer();
  try {
    await first.call("PUT", "/draft", { text: "typed in tab one" });
    assert.equal((await second.call("GET", "/draft")).json.text, "typed in tab one");
  } finally {
    await first.close();
    await second.close();
  }
});
