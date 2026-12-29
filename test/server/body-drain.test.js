// What happens to the *server* when a refused client hangs up mid-drain.
//
// `server.js` exits on `uncaughtException` — deliberately, so a crash lands as one traceable log line
// instead of a dump interleaved into the access log. That makes the drain's error handling load-bearing
// in a way an in-process test can't show: `discardRequestBody` runs detached behind the 413, so a throw
// that escapes it (a reset surfacing on the socket it is still reading, say) reaches `uncaughtException`
// and the process dies. The previous pass verified the survival by hand; this file locks it in, so a
// refactor that lets the drain throw fails a test instead of taking down a container under
// `restart: unless-stopped`.
//
// It runs the real `server.js` in a child for the same reason the health-route tests do: the thing under
// test is the process's own survival, which an in-process server can't demonstrate.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import net from "node:net";

import { HEALTH_PATH } from "../../src/routes/health.js";

const ROOT = new URL("../../", import.meta.url).pathname;

/**
 * How much refused body is kept in flight, unacknowledged, at the moment of the reset. Far more than a
 * kernel buffer holds, so the server provably still has unread bytes coming — which is what makes the
 * abort a *mid-drain* one rather than one that lands on an already-idle connection.
 */
const BACKLOG_BYTES = 4 * 1024 * 1024;

/**
 * Runs the real `server.js` with the limiter off, so the 413 below is the only refusal in play and an
 * ambient ceiling from the caller's environment can't turn the follow-up probe into a 429.
 *
 * `exited` is set the moment the child leaves, for the whole life of the test — not just while it is
 * coming up. A crash caused by the reset can land a beat after the probes, so a liveness check that
 * only samples `exitCode` once can race ahead of it; the surviving handle is what the test asserts on.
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
      LOG_LEVEL: "error",
      RATE_LIMIT_PER_SECOND: "0",
    },
  });

  let exited = null;
  child.once("exit", (code, signal) => {
    exited = { code, signal };
  });

  const origin = `http://127.0.0.1:${port}`;
  const died = new Promise((_, reject) => child.once("exit", (code) => reject(new Error(`server exited (${code})`))));
  await Promise.race([
    (async () => {
      for (let i = 0; i < 200; i += 1) {
        try {
          if ((await fetch(`${origin}${HEALTH_PATH}`)).ok) return;
        } catch {
          /* not bound yet */
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      throw new Error("server never came up");
    })(),
    died,
  ]);

  const close = () =>
    new Promise((resolve) => {
      if (exited) return resolve();
      child.once("exit", resolve);
      child.kill("SIGTERM");
    });

  return { port, origin, exited: () => exited, close };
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

test("a client that resets mid-drain does not take the server down", async () => {
  // `PUT /filename-settings` is the smallest legitimate body limit on the server (4KB), so the 413
  // lands almost immediately and everything after it is the drain. The headers are what a same-origin
  // page sends, so the request reaches the handler rather than one of the gates.
  const server = await startRealServer();
  try {
    const socket = net.connect(server.port, "127.0.0.1");
    let received = "";
    socket.on("data", (chunk) => (received += chunk.toString("latin1")));
    // A reset on the write side must not surface as an error here; the test is about the server.
    socket.on("error", () => {});
    await new Promise((resolve) => socket.once("connect", resolve));

    try {
      socket.write(
        [
          "PUT /filename-settings HTTP/1.1",
          `host: 127.0.0.1:${server.port}`,
          `origin: http://127.0.0.1:${server.port}`,
          "content-type: application/json",
          "transfer-encoding: chunked",
          "",
          "",
        ].join("\r\n"),
      );

      // Chunked and never terminated: the body has no last chunk, so the only thing that can end the
      // drain is the connection itself. That's what makes "still queued at reset time" a proof rather
      // than a guess — see the assertion below.
      const frame = `${"10000"}\r\n${"x".repeat(65536)}\r\n`;
      const topUp = () => {
        // Bounded, and it stops on its own once the backlog is deep enough. A socket that has stopped
        // accepting is fine here — the queue just sits there, which is exactly what we want.
        for (let i = 0; i < 512 && socket.writableLength < BACKLOG_BYTES; i += 1) socket.write(frame);
      };

      topUp();
      for (let i = 0; i < 200; i += 1) {
        if (received.includes("413")) break;
        topUp();
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.match(received, /413/, `expected a 413, got: ${received.split("\r\n")[0] || "(nothing)"}`);

      // The mid-drain guarantee comes from the body itself: chunked and never terminated, so the
      // discard can never reach the end of it and is running at every moment between the 413 and the
      // reset. Give the server a bounded chance to drain before asserting; an immediate check races
      // the socket's own buffering under load.
      for (let i = 0; i < 200 && socket.writableLength >= BACKLOG_BYTES; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.ok(
        socket.writableLength < BACKLOG_BYTES,
        `the discard should be keeping up with the client, but ${socket.writableLength} bytes were queued unread`,
      );

      // The abort: RST while the server is discarding.
      socket.resetAndDestroy();

      // Give the reset time to reach the server and any escaping error to surface as a crash. The
      // server-side socket can close a beat after the client's RST, so a liveness check that fires too
      // soon would pass even if the process were about to die.
      await new Promise((resolve) => setTimeout(resolve, 400));

      // Still alive and answering — the child would have exited (and `startRealServer`'s `died` race
      // would have rejected) had the reset escaped into `uncaughtException`.
      const probe = await fetch(`${server.origin}${HEALTH_PATH}`);
      assert.equal(probe.status, 200, "the server survived the mid-drain reset");
      assert.deepEqual(await probe.json(), { status: "ok" });

      // And serving properly, not just still bound: a real route answers too.
      const queue = await fetch(`${server.origin}/queue`, { headers: { host: `127.0.0.1:${server.port}` } });
      assert.equal(queue.status, 200, "ordinary routes still work after the abort");

      // The definitive check, after everything above: the process never exited on its own. A crash
      // triggered by the reset can land a beat after the probes (the server-side socket tears down
      // late), so settle once more before deciding the process is healthy — otherwise the check can
      // race ahead of the very death it exists to catch.
      await new Promise((resolve) => setTimeout(resolve, 300));
      assert.equal(server.exited(), null, `the server process died on the mid-drain reset: ${JSON.stringify(server.exited())}`);
    } finally {
      socket.destroy();
    }
  } finally {
    await server.close();
  }
});

test("an oversized body does not poison the keep-alive connection it was refused on", async () => {
  // The 413 is written with `Connection: keep-alive`, so the client is entitled to reuse the socket.
  // That only holds if the refused body is actually consumed: bytes left unread keep Node's parser
  // mid-request, and the client's *next* request on that connection is never parsed or answered. The
  // socket then sits there until `requestTimeout` destroys it 120 seconds later.
  const server = await startRealServer();
  try {
    const socket = net.connect(server.port, "127.0.0.1");
    let received = "";
    socket.on("data", (chunk) => (received += chunk.toString("latin1")));
    socket.on("error", () => {});
    await new Promise((resolve) => socket.once("connect", resolve));

    const body = "x".repeat(100 * 1024); // `PUT /filename-settings` caps its body at 4KB
    socket.write(
      [
        "PUT /filename-settings HTTP/1.1",
        `host: 127.0.0.1:${server.port}`,
        `origin: http://127.0.0.1:${server.port}`,
        "content-type: application/json",
        `content-length: ${body.length}`,
        "connection: keep-alive",
        "",
        body,
      ].join("\r\n"),
    );

    await waitFor(() => received.includes("413"), "the 413");

    // Same socket, second request. If the discarded bytes were never read, this never gets an answer.
    received = "";
    socket.write(`GET ${HEALTH_PATH} HTTP/1.1\r\nhost: 127.0.0.1:${server.port}\r\nconnection: keep-alive\r\n\r\n`);
    await waitFor(() => received.includes("HTTP/"), "the follow-up request to be answered");
    assert.match(received.split("\r\n")[0], /200/, "the connection is still usable after a 413");

    socket.destroy();
  } finally {
    await server.close();
  }
});

/** Resolves once `ready()` is true, and fails loudly rather than hanging if it never is. */
async function waitFor(ready, what) {
  for (let i = 0; i < 200; i += 1) {
    if (ready()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.fail(`timed out waiting for ${what}`);
}
