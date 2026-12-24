import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";

// The settings are the one thing the server writes to disk, and the route is the only way anyone
// reaches it. What's pinned down here is the HTTP contract the page depends on: a `GET` that always
// answers with a complete object, a `PUT` that stores and answers with what it stored, a `400` that
// says which field was wrong, and a body cap small enough that a scripted client can't make the
// server hold anything meaningful.
//
// Like draft-route.test.js, this file imports router.js and the handlers by name, so a typo in
// either leaves the suite red rather than green-with-a-server-that-won't-boot.

// The store's singleton persists to DATA_DIR, so point that at a throwaway folder before anything
// loads. Otherwise these tests read and write the developer's real settings.
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "badge-settings-route-"));

const { createRoutes } = await import("../../src/router.js");
const { MAX_BODY_BYTES, handleFilenameSettings, handleFilenameSettingsStatus } = await import(
  "../../src/routes/filename-settings.js"
);
const { filenameSettings } = await import("../../src/settings/filename-settings.js");
const { DEFAULT_ORDER, DEFAULT_SETTINGS } = await import("../../shared/filename.js");
const { checkAccess } = await import("../../src/http/access.js");
const { sendError } = await import("../../src/http/helpers.js");

const CUSTOM = { order: ["time", "date", "title", "username", "game"], enabled: ["time", "title"], dateFormat: "dmy" };

/**
 * A server whose only real routes are the two settings ones, behind the same access gate server.js
 * runs — so a cross-site `PUT` is refused by the pipeline a browser actually hits.
 */
async function startServer() {
  const routes = createRoutes({
    handleAdd: notReached,
    handleAddStatus: notReached,
    handleAddCancel: notReached,
    handleDownload: notReached,
    handleDownloadStatus: notReached,
    handleDownloadCancel: notReached,
    handleDraft: notReached,
    handleDraftStatus: notReached,
    handleFilenameSettings,
    handleFilenameSettingsStatus,
    handleQueue: notReached,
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
  const call = async (method, route, body, headers = {}) => {
    const payload = body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body);
    const response = await new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port,
          method,
          path: route,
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

/** Puts the singleton back on the defaults, so a test can't leak its settings into the next one. */
function reset() {
  filenameSettings.set(DEFAULT_SETTINGS);
}

test("a GET answers with the defaults when nothing has been written", async () => {
  reset();
  const server = await startServer();
  try {
    const answer = await server.call("GET", "/filename-settings");
    assert.equal(answer.status, 200);
    assert.deepEqual(answer.json, { order: DEFAULT_ORDER, enabled: DEFAULT_ORDER, dateFormat: "iso" });
    assert.match(answer.headers["content-type"], /application\/json/);
    assert.equal(answer.headers["cache-control"], "no-store", "a second tab must never read a cached template");
  } finally {
    await server.close();
  }
});

test("a PUT stores the settings and answers with what it stored", async () => {
  reset();
  const server = await startServer();
  try {
    const written = await server.call("PUT", "/filename-settings", CUSTOM);
    assert.equal(written.status, 200);
    assert.deepEqual(written.json, CUSTOM, "the reply is the stored settings, not an echo of the request");

    const back = await server.call("GET", "/filename-settings");
    assert.deepEqual(back.json, CUSTOM);
  } finally {
    await server.close();
  }
});

test("the last write wins, and a write is idempotent", async () => {
  // Two tabs writing at once is last-write-wins, exactly as with the links box's draft: the server
  // holds one object, has no version number, and has no way to tell one tab from another. The page
  // adopts the reply rather than trusting what it sent, which is what makes that survivable.
  reset();
  const server = await startServer();
  try {
    await server.call("PUT", "/filename-settings", CUSTOM);
    const again = await server.call("PUT", "/filename-settings", CUSTOM);
    assert.equal(again.status, 200);
    assert.deepEqual(again.json, CUSTOM);

    const other = { order: [...DEFAULT_ORDER].reverse(), enabled: ["game"], dateFormat: "compact" };
    await server.call("PUT", "/filename-settings", other);
    assert.deepEqual((await server.call("GET", "/filename-settings")).json, other);
  } finally {
    await server.close();
  }
});

test("a PUT of the defaults is a normal write, not a special case", async () => {
  // Reset sends the defaults. If the route treated that as "clear", a second tab would still be
  // showing the old template after a reset.
  reset();
  const server = await startServer();
  try {
    await server.call("PUT", "/filename-settings", CUSTOM);
    const resetted = await server.call("PUT", "/filename-settings", DEFAULT_SETTINGS);
    assert.equal(resetted.status, 200);
    assert.deepEqual(resetted.json, { order: DEFAULT_ORDER, enabled: DEFAULT_ORDER, dateFormat: "iso" });
  } finally {
    await server.close();
  }
});

// ---- refusals ----

const BAD = [
  ["an empty body", ""],
  ["a JSON array", "[]"],
  ["a bare string", '"iso"'],
  ["a settings object missing `enabled`", JSON.stringify({ order: DEFAULT_ORDER, dateFormat: "iso" })],
  ["an `enabled` list that is empty", JSON.stringify({ order: DEFAULT_ORDER, enabled: [], dateFormat: "iso" })],
  ["an `order` that repeats a part", JSON.stringify({ order: ["game", "game", "username", "title", "date", "time"], enabled: ["title"], dateFormat: "iso" })],
  ["an unknown date format", JSON.stringify({ order: DEFAULT_ORDER, enabled: ["title"], dateFormat: "beep" })],
];

for (const [label, body] of BAD) {
  test(`a PUT of ${label} is a 400 that leaves the stored settings alone`, async () => {
    reset();
    const server = await startServer();
    try {
      await server.call("PUT", "/filename-settings", CUSTOM);
      const refused = await server.call("PUT", "/filename-settings", body);
      assert.equal(refused.status, 400, `${label} must be refused`);
      assert.match(refused.text, /\S/, "the 400 has to carry a sentence the page can show");

      assert.deepEqual((await server.call("GET", "/filename-settings")).json, CUSTOM, "a refused write changes nothing");
    } finally {
      await server.close();
    }
  });
}

test("a body over the cap is refused rather than truncated", async () => {
  // Half a template is worse than none: the panel would show a name the files don't have. So the
  // cap refuses, and it's small enough that a scripted client can't make the server hold anything.
  reset();
  const server = await startServer();
  try {
    await server.call("PUT", "/filename-settings", CUSTOM);
    const padding = "x".repeat(MAX_BODY_BYTES);
    const refused = await server.call("PUT", "/filename-settings", { ...CUSTOM, padding });
    assert.ok(refused.status === 413 || refused.status === 400, `expected a refusal, got ${refused.status}`);
    assert.deepEqual((await server.call("GET", "/filename-settings")).json, CUSTOM);
  } finally {
    await server.close();
  }
});

test("the cap leaves room for a hand-written settings body", async () => {
  // The cap has to refuse an attack without refusing the real thing. This is the same object with
  // generous whitespace — what someone pasting a template by hand would send.
  const roomy = JSON.stringify(CUSTOM, null, 4);
  assert.ok(Buffer.byteLength(roomy) < MAX_BODY_BYTES, `${Buffer.byteLength(roomy)} bytes against a ${MAX_BODY_BYTES} cap`);
});

test("a cross-site PUT is refused by the access gate", async () => {
  // The settings are a write, so they sit behind the same gate as the queue and the draft. Without
  // it, any page the user visits could change what their next download is called.
  reset();
  const server = await startServer();
  try {
    const refused = await server.call("PUT", "/filename-settings", CUSTOM, { origin: "https://evil.example" });
    assert.ok(refused.status >= 400, `expected the gate to refuse, got ${refused.status}`);
    assert.deepEqual((await server.call("GET", "/filename-settings")).json, {
      order: DEFAULT_ORDER,
      enabled: DEFAULT_ORDER,
      dateFormat: "iso",
    });
  } finally {
    await server.close();
  }
});

test("a GET with no Origin header still works, because it changes nothing", async () => {
  reset();
  const server = await startServer();
  try {
    // A hand-written `curl` sends no Origin at all, and a read must still work: the gate only
    // guards methods that change something.
    const answer = await new Promise((resolve, reject) => {
      const req = http.request(
        { host: "127.0.0.1", port: server.port, method: "GET", path: "/filename-settings", headers: { host: `127.0.0.1:${server.port}` } },
        (response) => {
          let text = "";
          response.setEncoding("utf8");
          response.on("data", (chunk) => (text += chunk));
          response.on("end", () => resolve({ status: response.statusCode, json: JSON.parse(text) }));
        },
      );
      req.on("error", reject);
      req.end();
    });
    assert.equal(answer.status, 200);
    assert.deepEqual(answer.json, { order: DEFAULT_ORDER, enabled: DEFAULT_ORDER, dateFormat: "iso" });
  } finally {
    await server.close();
  }
});

test("a disk write failure is a 500 and leaves the stored settings alone", async () => {
  reset();
  const server = await startServer();
  const file = path.join(process.env.DATA_DIR, "settings.json");
  try {
    fs.rmSync(file);
    fs.mkdirSync(file);
    const refused = await server.call("PUT", "/filename-settings", CUSTOM);
    assert.equal(refused.status, 500);
    assert.match(refused.text, /couldn't be saved to disk/);
    assert.deepEqual(fs.readdirSync(path.dirname(file)).filter((name) => name.endsWith(".tmp")), []);
    assert.deepEqual((await server.call("GET", "/filename-settings")).json, {
      order: DEFAULT_ORDER,
      enabled: DEFAULT_ORDER,
      dateFormat: "iso",
    });
  } finally {
    fs.rmSync(file, { recursive: true, force: true });
    reset();
    await server.close();
  }
});

test("a method the route doesn't offer is refused with 405 and an Allow header", async () => {
  reset();
  const server = await startServer();
  try {
    // `/filename-settings` is a known API path with a defined method set (GET and PUT), so a wrong
    // method is a 405 with the real options in `Allow`, not a 404. The old `404 || 405` let the
    // router fall through to the file lookup and still pass, which hid whether the 405 was real.
    const answer = await server.call("DELETE", "/filename-settings");
    assert.equal(answer.status, 405);
    assert.deepEqual(answer.headers.allow?.split(", ").sort(), ["GET", "PUT"]);
  } finally {
    await server.close();
  }
});
