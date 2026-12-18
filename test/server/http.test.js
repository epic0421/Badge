import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { Readable } from "node:stream";

import { BodyTooLargeError, readRequestBody, readJsonBody, sendError, isIpLiteral } from "../../src/http/helpers.js";

/** A request-shaped readable that emits `chunks` with a real pause between them. */
function fakeRequest(chunks) {
  const stream = Readable.from(chunks.map((c) => (Buffer.isBuffer(c) ? c : Buffer.from(c))));
  return stream;
}

test("a multi-byte character split across chunks survives", () => {
  // "João" as UTF-8 is 5 bytes for 4 characters; "ã" is 0xC3 0xA3. Splitting between them is
  // what a real TCP boundary does. Decoding each chunk on its own turns it into U+FFFD, which
  // still parses as JSON — so the profile was silently looked up under the wrong name.
  const bytes = Buffer.from(JSON.stringify({ url: "https://medal.tv/u/João" }), "utf8");
  const split = bytes.indexOf(0xa3) + 1; // straight after the second byte of "ã"
  assert.ok(split > 0 && split < bytes.length);

  const body = readRequestBody(fakeRequest([bytes.subarray(0, split), bytes.subarray(split)]));
  return body.then((text) => {
    assert.equal(JSON.parse(text).url, "https://medal.tv/u/João");
  });
});

test("the body limit is counted in bytes and raises BodyTooLargeError", async () => {
  // "é" is two bytes but one character, so a character-counted limit would let this through.
  const text = "é".repeat(10); // 20 bytes
  await assert.rejects(readRequestBody(fakeRequest([text]), 10), BodyTooLargeError);
  assert.equal(await readRequestBody(fakeRequest([text]), 20), text);
});

test("readJsonBody returns null for malformed or rejected payloads", async () => {
  assert.equal(await readJsonBody(fakeRequest(["not json"])), null);
  assert.equal(await readJsonBody(fakeRequest([""])), null);
  assert.equal(await readJsonBody(fakeRequest(["[]"]), { validate: (v) => Array.isArray(v?.urls) }), null);
  assert.deepEqual(await readJsonBody(fakeRequest(['{"urls":[]}']), { validate: (v) => Array.isArray(v?.urls) }), {
    urls: [],
  });
});

test("readJsonBody lets a too-large body through to the caller as 413", async () => {
  await assert.rejects(readJsonBody(fakeRequest(["x".repeat(100)]), { maxBytes: 10 }), BodyTooLargeError);
});

test("an oversized body drains the request so the connection survives", async () => {
  // The bug: `for await` destroys the request stream when the loop exits early, so the unread bytes
  // were stranded in the socket. The 413 still went out, but the connection could not be reused — a
  // client still writing saw a reset instead of the answer, and a keep-alive client lost its socket.
  //
  // A raw socket is the only way to see this: `fetch` and `http.request` both hide a torn-down
  // connection behind an error, and the whole point is what happens to the *connection* after the 413.
  const server = http.createServer(async (request, response) => {
    try {
      await readRequestBody(request, 100);
      response.end("ok");
    } catch (error) {
      if (!(error instanceof BodyTooLargeError)) throw error;
      sendError(response, 413, "body too large");
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;

  const socket = net.connect(port, "127.0.0.1");
  let received = "";
  socket.on("data", (chunk) => (received += chunk.toString("latin1")));
  await new Promise((resolve) => socket.once("connect", resolve));

  try {
    // Dribbled so the server trips the cap long before the last byte arrives — the state that used to
    // leave the stream paused with a body still in flight.
    const body = "x".repeat(5000);
    socket.write(
      `POST /x HTTP/1.1\r\nhost: x\r\ncontent-length: ${body.length}\r\nconnection: keep-alive\r\n\r\n`,
    );
    for (let i = 0; i < 10; i += 1) {
      socket.write(body.slice(i * 500, i * 500 + 500));
      await new Promise((resolve) => setTimeout(resolve, 5));
    }

    await waitFor(() => received.includes("413"), "the 413");
    assert.match(received, /413 Payload Too Large/);

    // The proof it drained rather than hung: a second request on the *same* connection is answered.
    received = "";
    socket.write("GET /next HTTP/1.1\r\nhost: x\r\nconnection: keep-alive\r\n\r\n");
    await waitFor(() => received.includes("200"), "the follow-up response on the reused connection");
    assert.match(received, /HTTP\/1\.1 200 OK/);
  } finally {
    socket.destroy();
    await new Promise((resolve) => server.close(resolve));
  }
});

/** Polls `ready` until it's true, so a test can wait for bytes to arrive without a fixed sleep. */
async function waitFor(ready, what) {
  for (let i = 0; i < 200; i += 1) {
    if (ready()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${what}`);
}

test("isIpLiteral accepts addresses and rejects names", () => {
  assert.equal(isIpLiteral("127.0.0.1"), true);
  assert.equal(isIpLiteral("127.0.0.1:3000"), true);
  assert.equal(isIpLiteral("[::1]"), true);
  assert.equal(isIpLiteral("[::1]:3000"), true);
  assert.equal(isIpLiteral("localhost"), false);
  assert.equal(isIpLiteral("medal.example.test"), false);
  assert.equal(isIpLiteral(""), false);
  assert.equal(isIpLiteral(undefined), false);
});
