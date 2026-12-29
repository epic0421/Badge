import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import net from "node:net";

import { createRoutes } from "../../src/router.js";
import { checkAccess } from "../../src/http/access.js";
import { sendError } from "../../src/http/helpers.js";
import { handleHealth, HEALTH_PATH } from "../../src/routes/health.js";

// The liveness probe. Two things are worth pinning down, and they're checked at different levels:
//
//   1. the *answer* — 200, JSON, `{"status":"ok"}`, no cache — which is the handler's, and is tested
//      against a real `node:http` server the way the other route tests do; and
//   2. the *exemption* — that it answers even when the Host isn't allow-listed and the request looks
//      cross-site — which lives in server.js, so it's tested against the real server.js in a child.
//
// The second can't be tested through the router: the gates run before `dispatch`, so a router-level
// test would only ever prove the handler works for a caller who already passed them.

const ROOT = new URL("../../", import.meta.url).pathname;

/** A server whose only real route is the probe, behind the same access gate server.js runs. */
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
    handleFilenameSettings: notReached,
    handleFilenameSettingsStatus: notReached,
    handleQueue: notReached,
    handleHealth,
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

  const call = async (method, path, headers = {}) => {
    const response = await new Promise((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port, method, path, headers }, resolve);
      req.on("error", reject);
      req.end();
    });
    const text = await new Promise((resolve) => {
      let acc = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => (acc += chunk));
      response.on("end", () => resolve(acc));
    });
    return { status: response.statusCode, headers: response.headers, text };
  };

  return { port, call, close: () => new Promise((resolve) => server.close(resolve)) };
}

function notReached() {
  throw new Error("route reached that this test didn't wire up");
}

test("GET /healthz answers 200 with the fixed status object", async () => {
  const server = await startServer();
  try {
    const response = await server.call("GET", HEALTH_PATH, { host: `127.0.0.1:${server.port}` });
    assert.equal(response.status, 200);
    assert.deepEqual(JSON.parse(response.text), { status: "ok" });
    assert.match(response.headers["content-type"], /application\/json/);
    assert.equal(response.headers["cache-control"], "no-store", "a probe result is never a cacheable thing");
  } finally {
    await server.close();
  }
});

test("the probe's answer is the same whatever the request looks like", async () => {
  // The exemption in server.js is only safe because the handler ignores its request. This is the
  // handler half of that promise: nothing a caller sends changes the answer.
  const server = await startServer();
  try {
    const plain = await server.call("GET", HEALTH_PATH, { host: `127.0.0.1:${server.port}` });
    const withQuery = await server.call("GET", `${HEALTH_PATH}?verbose=1&job=abc`, { host: `127.0.0.1:${server.port}` });
    assert.equal(withQuery.status, 200);
    assert.equal(withQuery.text, plain.text, "a query string changes nothing");
  } finally {
    await server.close();
  }
});

test("the probe is GET-only, and a wrong method says so", async () => {
  const server = await startServer();
  try {
    const post = await server.call("POST", HEALTH_PATH, {
      host: `127.0.0.1:${server.port}`,
      origin: `http://127.0.0.1:${server.port}`,
      "content-type": "application/json",
    });
    assert.equal(post.status, 405);
    assert.equal(post.headers.allow, "GET");
  } finally {
    await server.close();
  }
});

// ---- the exemption, against the real server.js ----

/**
 * Runs the real `server.js` with an `ALLOWED_HOSTS` that matches nothing a probe would send, so a
 * request that reaches the probe proves it got past the gate rather than that the gate was friendly.
 */
async function startRealServer() {
  const port = await freePort();
  const child = spawn(process.execPath, ["server.js"], {
    cwd: ROOT,
    stdio: "ignore",
    env: {
      ...process.env,
      PORT: String(port),
      HOST: "127.0.0.1",
      // A name a probe would never send, and which isn't the one the requests below use — so a
      // request that reaches the probe proves it got past the gate, not that the gate was friendly.
      ALLOWED_HOSTS: "badge-allowed.test",
      LOG_LEVEL: "error",
      // Off: these cases are about the gates, and an ambient ceiling from the caller's environment
      // shouldn't be able to turn a 200 into a 429. The limiter has its own test file.
      RATE_LIMIT_PER_SECOND: "0",
    },
  });

  const origin = `http://127.0.0.1:${port}`;
  const exited = new Promise((_, reject) => child.once("exit", (code) => reject(new Error(`server exited (${code})`))));
  await Promise.race([
    (async () => {
      for (let i = 0; i < 200; i += 1) {
        try {
          // Poll the probe itself: it's the endpoint under test, and it's the cheapest one.
          if ((await fetch(`${origin}${HEALTH_PATH}`)).ok) return;
        } catch {
          /* not bound yet */
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      throw new Error("server never came up");
    })(),
    exited,
  ]);

  const close = () =>
    new Promise((resolve) => {
      child.once("exit", resolve);
      child.kill("SIGTERM");
    });

  return { port, origin, close };
}

async function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      probe.close(() => resolve(address && typeof address === "object" ? address.port : 0));
    });
  });
}

/** One raw request, so the Host header can be something the allow-list refuses. */
async function rawRequest(port, lines) {
  const socket = net.connect(port, "127.0.0.1");
  const closed = new Promise((resolve) => socket.once("end", resolve));
  socket.setEncoding("utf8");
  let text = "";
  socket.on("data", (chunk) => (text += chunk));
  await new Promise((resolve) => socket.once("connect", resolve));
  socket.write(`${lines.join("\r\n")}\r\n\r\n`);
  // The response is tiny and unchunked, so a short settle is enough; the socket is then dropped.
  await Promise.race([closed, new Promise((resolve) => setTimeout(resolve, 500))]);
  socket.destroy();
  return text;
}

test("the probe answers even when the Host is not allow-listed", async () => {
  const server = await startRealServer();
  try {
    // A container runtime or an external monitor sends whatever Host it likes. Requiring one on the
    // allow-list would make a healthcheck fail for a hostname the monitor never heard of.
    const response = await rawRequest(server.port, [`GET ${HEALTH_PATH} HTTP/1.1`, "host: badge-refused.test"]);
    assert.match(response, /200 OK/, `expected the probe to answer, got: ${response.split("\r\n")[0]}`);
    assert.match(response, /\{"status":"ok"\}/);
  } finally {
    server.close();
  }
});

test("the exemption is scoped to the probe: a cross-site write is still refused", async () => {
  // Both requests below arrive with a Host the allow-list refuses and headers that read as cross-site.
  // The probe answers; the queue does not. That pairing is the whole point — it's what keeps the
  // exemption from quietly becoming a way past the gates.
  const server = await startRealServer();
  try {
    const probe = await rawRequest(server.port, [
      `GET ${HEALTH_PATH} HTTP/1.1`,
      "host: badge-refused.test",
      "origin: http://evil.test",
      "sec-fetch-site: cross-site",
    ]);
    assert.match(probe, /200 OK/, `expected the probe to answer, got: ${probe.split("\r\n")[0]}`);

    // The same-looking caller asking for a *write* is refused twice over: first by the Host gate,
    // which runs before the cross-site one.
    const write = await rawRequest(server.port, [
      "POST /queue HTTP/1.1",
      "host: badge-refused.test",
      "origin: http://evil.test",
      "content-type: application/json",
      "content-length: 2",
    ]);
    assert.match(write, /400/, `expected the Host gate to refuse, got: ${write.split("\r\n")[0]}`);

    // And with a Host it would accept, the cross-site gate is what stops it — so the second gate is
    // intact too, not just the first.
    const crossSite = await rawRequest(server.port, [
      "POST /queue HTTP/1.1",
      `host: 127.0.0.1:${server.port}`,
      "origin: http://evil.test",
      "content-type: application/json",
      "content-length: 2",
    ]);
    assert.match(crossSite, /403/, `expected the cross-site gate to refuse, got: ${crossSite.split("\r\n")[0]}`);
  } finally {
    server.close();
  }
});

test("a query string does not exempt the probe from the Host gate", async () => {
  const server = await startRealServer();
  try {
    const response = await rawRequest(server.port, [
      `GET ${HEALTH_PATH}?verbose=1 HTTP/1.1`,
      "host: badge-refused.test",
    ]);
    assert.match(response, /400/, `expected the Host gate to answer, got: ${response.split("\r\n")[0]}`);
    assert.match(response, /bad host/);
  } finally {
    server.close();
  }
});

test("a non-GET to the probe is not exempt from the Host gate", async () => {
  // The bypass is written to match the one registered route exactly. A `POST /healthz` from a refused
  // Host must still be a `400 bad host`, so the exemption can never widen into a way past the gate.
  const server = await startRealServer();
  try {
    const response = await rawRequest(server.port, [
      `POST ${HEALTH_PATH} HTTP/1.1`,
      "host: badge-refused.test",
      "content-length: 0",
    ]);
    assert.match(response, /400/, `expected the Host gate to answer, got: ${response.split("\r\n")[0]}`);
    assert.match(response, /bad host/);
  } finally {
    server.close();
  }
});
