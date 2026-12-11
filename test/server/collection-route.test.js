import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

import { createRoutes } from "../../src/router.js";
import { createCollectionHandler } from "../../src/routes/collection.js";
import { createCollectionStore } from "../../src/collection/store.js";
import { checkAccess } from "../../src/http/access.js";
import { sendError } from "../../src/http/helpers.js";

// Two things are covered here. The route's own contract (a bad body is refused, a patch of an empty
// grid is a 404 the page can act on, the reply is always the server's grid rather than the page's
// intent), and the wiring: this file imports router.js and server.js's handler by name, so a typo in
// either leaves the suite red rather than green-with-a-server-that-won't-boot — an ESM named import
// of a missing export is a link-time error that otherwise only shows at startup.

const card = (link, extra = {}) => ({ link, title: link.split("/").pop(), ...extra });

/**
 * A server whose only real route is `/collection`, wrapped in the same access gate server.js runs
 * before dispatching — so what's tested is the pipeline a browser actually hits, not the handler in
 * isolation.
 */
async function startServer(store = createCollectionStore()) {
  const routes = createRoutes({
    handleMetadata: notReached,
    handleProfile: notReached,
    handleProfileStatus: notReached,
    handleProfileCancel: notReached,
    handleSizes: notReached,
    handleResolve: notReached,
    handleDownload: notReached,
    handleDownloadStatus: notReached,
    handleDownloadCancel: notReached,
    handleCollection: createCollectionHandler({ store }),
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
  /** One same-origin request. */
  const call = async (method, path, body) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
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

  return { store, port, call, close: () => new Promise((resolve) => server.close(resolve)) };
}

function notReached() {
  throw new Error("route reached that this test didn't wire up");
}

test("a fresh instance reads as an empty grid, not an error", async () => {
  const server = await startServer();
  try {
    const first = await server.call("GET", "/collection");
    assert.equal(first.status, 200);
    assert.deepEqual(first.json, { clips: [] }, "nothing stored yet is not an error");
    assert.equal(first.headers["cache-control"], "no-store", "a grid is never a cacheable thing");
    assert.equal(first.headers["set-cookie"], undefined, "there is no identity to mint any more");
  } finally {
    await server.close();
  }
});

test("a write is seen by the next read", async () => {
  const server = await startServer();
  try {
    const mine = await server.call("PUT", "/collection", {
      clips: [card("https://medal.tv/c/1"), card("https://medal.tv/c/2", { selected: false })],
    });
    assert.equal(mine.status, 200);
    assert.deepEqual(mine.json.clips.map((c) => c.link), ["https://medal.tv/c/1", "https://medal.tv/c/2"]);

    const back = await server.call("GET", "/collection");
    assert.deepEqual(back.json.clips.map((c) => [c.link, c.selected]), [
      ["https://medal.tv/c/1", true],
      ["https://medal.tv/c/2", false],
    ]);
  } finally {
    await server.close();
  }
});

test("a write echoes what the server kept, not what the page meant to send", async () => {
  const server = await startServer();
  try {
    const response = await server.call("PUT", "/collection", {
      clips: [card("https://medal.tv/c/ok"), { title: "no link, no url" }, null, 7],
    });
    assert.deepEqual(response.json.clips.map((c) => c.link), ["https://medal.tv/c/ok"]);
  } finally {
    await server.close();
  }
});

test("a write that hit the card cap tells the page how many clips didn't fit", async () => {
  // A stub store, so the test is about the route surfacing `dropped` — not about pushing five
  // thousand cards through HTTP. The real cap and its counting are covered in collection-store.test.js.
  const stub = {
    get: () => [],
    set: () => ({ cards: [{ link: "https://medal.tv/c/1" }], dropped: 3 }),
    mergeCards: () => null,
    patchSelection: () => null,
    clear: () => {},
  };
  const server = await startServer(stub);
  try {
    const response = await server.call("PUT", "/collection", { clips: [card("https://medal.tv/c/1")] });
    assert.equal(response.status, 200);
    assert.equal(response.json.dropped, 3, "the page is told, so it can warn the user");
  } finally {
    await server.close();
  }
});

test("a write within the cap carries no `dropped` field", async () => {
  const server = await startServer();
  try {
    const response = await server.call("PUT", "/collection", { clips: [card("https://medal.tv/c/1")] });
    assert.equal(response.json.dropped, undefined, "the common case sends nothing extra");
  } finally {
    await server.close();
  }
});

test("a body that isn't a clip list is refused rather than taken as an empty grid", async () => {
  // A page with a bug could send `{}`; treating that as "the user cleared everything" would quietly
  // empty somebody's collection, so it's a 400 instead.
  const server = await startServer();
  try {
    for (const body of [{}, { clips: "nope" }, { clips: {} }, null, "clips"]) {
      const response = await server.call("PUT", "/collection", body);
      assert.equal(response.status, 400, `${JSON.stringify(body)} must be refused`);
    }
  } finally {
    await server.close();
  }
});

test("ticking a clip patches it, and an empty grid says so", async () => {
  const server = await startServer();
  try {
    await server.call("PUT", "/collection", { clips: [card("https://medal.tv/c/1")] });

    const patched = await server.call("PATCH", "/collection", {
      updates: [{ link: "https://medal.tv/c/1", selected: false }],
    });
    assert.equal(patched.status, 200);
    assert.equal(patched.json.clips[0].selected, false);

    // Clear, so the next patch lands on an empty grid. 404 rather than a silent no-op: the page's
    // fallback is to push its whole grid, and it can only choose that if it learns the grid isn't there.
    await server.call("DELETE", "/collection");
    const missing = await server.call("PATCH", "/collection", {
      updates: [{ link: "https://medal.tv/c/1", selected: true }],
    });
    assert.equal(missing.status, 404);

    await server.call("PUT", "/collection", { clips: [card("https://medal.tv/c/1")] });
    const malformed = await server.call("PATCH", "/collection", { updates: "nope" });
    assert.equal(malformed.status, 400);
  } finally {
    await server.close();
  }
});

test("clearing empties the grid", async () => {
  const server = await startServer();
  try {
    await server.call("PUT", "/collection", { clips: [card("https://medal.tv/c/1")] });

    const cleared = await server.call("DELETE", "/collection");
    assert.equal(cleared.status, 200);
    assert.deepEqual(cleared.json, { clips: [] });

    const back = await server.call("GET", "/collection");
    assert.deepEqual(back.json, { clips: [] });
  } finally {
    await server.close();
  }
});

test("a cross-site page cannot write the grid", async () => {
  // The gate server.js runs in front of the router is the whole defence now that there's no identity
  // cookie: a hostile page can't get a JSON body through, so it can't overwrite what's on screen.
  const server = await startServer();
  try {
    const response = await new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port: server.port,
          method: "PUT",
          path: "/collection",
          headers: { host: "127.0.0.1", origin: "http://evil.test", "content-type": "application/json" },
        },
        resolve,
      );
      req.on("error", reject);
      req.end(JSON.stringify({ clips: [card("https://medal.tv/c/pwned")] }));
    });
    response.resume();
    await new Promise((resolve) => response.on("end", resolve));
    assert.ok(response.statusCode >= 400 && response.statusCode < 500, "refused, not applied");

    const back = await server.call("GET", "/collection");
    assert.deepEqual(back.json, { clips: [] }, "the refused write left nothing behind");
  } finally {
    await server.close();
  }
});

test("a wrong method on /collection is a 405 that names what's allowed", async () => {
  const server = await startServer();
  try {
    const response = await server.call("POST", "/collection", {});
    assert.equal(response.status, 405);
    assert.match(response.headers.allow, /GET/);
    assert.match(response.headers.allow, /PUT/);
  } finally {
    await server.close();
  }
});

test("patching whole cards merges them into the grid", async () => {
  // The write a page makes as the browser tears it down: too small to be the grid, so the server has
  // to be willing to lay it over the grid instead of replacing it.
  const server = await startServer();
  try {
    await server.call("PUT", "/collection", { clips: [card("https://medal.tv/c/1"), card("https://medal.tv/c/2")] });

    const patched = await server.call("PATCH", "/collection", {
      cards: [card("https://medal.tv/c/2", { size: 4096, probed: true, url: "https://cdn.example/2.mp4" })],
    });
    assert.equal(patched.status, 200);
    assert.deepEqual(
      patched.json.clips.map((c) => c.link),
      ["https://medal.tv/c/1", "https://medal.tv/c/2"],
      "the reply is the merged grid, so the page can adopt it rather than guess",
    );
    assert.equal(patched.json.clips[1].size, 4096);
    assert.equal(patched.json.clips[1].probed, true);
    assert.equal(patched.json.clips[0].url, "", "the untouched card is untouched");

    const back = await server.call("GET", "/collection");
    assert.equal(back.json.clips[1].size, 4096, "the merge was stored, not just echoed");
  } finally {
    await server.close();
  }
});

test("patching whole cards into an empty grid is the same 404 the tick gives", async () => {
  // One fallback for both patches: the page pushes its whole grid. It can only take it if the two
  // shapes answer alike.
  const server = await startServer();
  try {
    const missing = await server.call("PATCH", "/collection", { cards: [card("https://medal.tv/c/1")] });
    assert.equal(missing.status, 404);
  } finally {
    await server.close();
  }
});

test("a body that is neither cards nor updates is still refused", async () => {
  const server = await startServer();
  try {
    await server.call("PUT", "/collection", { clips: [card("https://medal.tv/c/1")] });
    const malformed = await server.call("PATCH", "/collection", { cards: "nope", updates: "nope" });
    assert.equal(malformed.status, 400);
  } finally {
    await server.close();
  }
});
