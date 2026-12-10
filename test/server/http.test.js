import { test } from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";

import { BodyTooLargeError, readRequestBody, readJsonBody, isIpLiteral } from "../../src/http/helpers.js";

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
