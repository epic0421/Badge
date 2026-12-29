import { test } from "node:test";
import assert from "node:assert/strict";

import { checkAccess } from "../../src/http/access.js";

/** A request as Node hands it to the server; `host` defaults to the normal case. */
const request = (method, headers = {}) => ({ method, headers: { host: "localhost:21475", ...headers } });

const JSON_BODY = { "content-type": "application/json" };

test("reads are never gated", () => {
  // A cross-site `GET` can't change anything, and blocking it would break nothing worth the risk —
  // but it also can't be prevented, so the gate leaves it alone and the checks stay focused.
  for (const method of ["GET", "HEAD", "OPTIONS"]) {
    assert.equal(checkAccess(request(method, { origin: "https://evil.test" })).ok, true, method);
  }
});

test("a same-origin browser write is allowed", () => {
  assert.deepEqual(checkAccess(request("POST", { origin: "http://localhost:21475", ...JSON_BODY })), { ok: true });
  assert.deepEqual(checkAccess(request("DELETE", { origin: "http://localhost:21475" })), { ok: true });
});

test("a write from another website is refused", () => {
  // This is the request the Host check cannot stop: the Host is legitimately `localhost`.
  for (const origin of ["https://evil.test", "http://localhost.evil.test", "null", "not a url", ""]) {
    const result = checkAccess(request("POST", { origin, ...JSON_BODY }));
    assert.equal(result.ok, false, origin || "(empty origin)");
    assert.equal(result.status, 403, origin || "(empty origin)");
  }
});

test("a Host with no port accepts the host's origin at any port", () => {
  // Behind a TLS-terminating proxy the browser's Origin is https://badge.example.lan while the
  // forwarded Host has no port. Requiring a port there would reject a working remote install, so a
  // Host that didn't name one means the port isn't this server's to check.
  for (const origin of ["https://badge.example.lan", "https://badge.example.lan:8443", "http://badge.example.lan:3000"]) {
    const result = checkAccess(request("POST", { host: "badge.example.lan", origin, ...JSON_BODY }));
    assert.equal(result.ok, true, origin);
  }
});

test("a Host that names a port refuses another app on the same host", () => {
  // The hole this closes: a second web app the user also runs, at http://localhost:3000, has the
  // same hostname as Badge, so a hostname-only comparison let that page POST to Badge. The Origin
  // has to name this server's port, not merely its host.
  // The scheme is still not compared — that's what lets a TLS-terminating proxy work — so only the
  // port is a new requirement here.
  for (const origin of ["http://localhost:3000", "http://localhost:8080", "http://localhost", "http://localhost:21476"]) {
    const result = checkAccess(request("POST", { origin, ...JSON_BODY }));
    assert.equal(result.ok, false, origin);
    assert.equal(result.status, 403, origin);
  }
  assert.equal(checkAccess(request("POST", { origin: "http://localhost:21475", ...JSON_BODY })).ok, true);
});

test("a port spelled as the scheme's default is the same origin", () => {
  // `http://localhost` and `http://localhost:80` are one origin, and a proxy that rewrites the Host
  // as `$host:$server_port` produces the spelled-out form.
  for (const [host, origin] of [
    ["localhost:80", "http://localhost"],
    ["localhost", "http://localhost:80"],
    ["localhost:443", "https://localhost"],
  ]) {
    assert.equal(checkAccess(request("POST", { host, origin, ...JSON_BODY })).ok, true, `${origin} against ${host}`);
  }
});

test("an IPv6 host matches its own origin", () => {
  // `new URL(...).hostname` keeps the brackets around an IPv6 address while the Host header's are
  // stripped, so the two never matched and every POST and DELETE from http://[::1]:21475 came back
  // 403 — the page loaded and was then unable to do anything at all.
  const cases = [
    ["[::1]:21475", "http://[::1]:21475"],
    ["[::1]", "http://[::1]"],
    ["[::1]", "http://[::1]:21475"], // a Host with no port doesn't check the port
    ["[::1]", "https://[::1]"], // and scheme-insensitive, for a TLS-terminating proxy
    ["[fe80::1]:21475", "http://[fe80::1]:21475"],
  ];
  for (const [host, origin] of cases) {
    const result = checkAccess(request("POST", { host, origin, ...JSON_BODY }));
    assert.equal(result.ok, true, `${origin} against ${host}`);
  }
});

test("an IPv6 host still refuses a different origin", () => {
  // A malformed bracketed host is a throw, and a throw is a refusal, not a pass.
  for (const origin of ["http://[::2]:21475", "http://[::1.evil.test]", "http://localhost:21475"]) {
    const result = checkAccess(request("POST", { host: "[::1]:21475", origin, ...JSON_BODY }));
    assert.equal(result.ok, false, origin);
    assert.equal(result.status, 403, origin);
  }
});

test("a suffix look-alike origin is refused", () => {
  const result = checkAccess(request("POST", { origin: "http://localhost.evil.test", ...JSON_BODY }));
  assert.equal(result.ok, false);
  assert.equal(result.status, 403);
});

test("sec-fetch-site decides when there is no Origin", () => {
  assert.equal(checkAccess(request("POST", { "sec-fetch-site": "cross-site", ...JSON_BODY })).status, 403);
  assert.equal(checkAccess(request("POST", { "sec-fetch-site": "cross-origin", ...JSON_BODY })).status, 403);
  assert.equal(checkAccess(request("POST", { "sec-fetch-site": "same-origin", ...JSON_BODY })).ok, true);
  // `none` is an address-bar navigation or a native client, which the docs show curl-style use of.
  assert.equal(checkAccess(request("POST", { "sec-fetch-site": "none", ...JSON_BODY })).ok, true);
});

test("a POST without a JSON body is refused", () => {
  // A cross-origin form post can only ever be one of these three, so this is the check that makes
  // the attack uncraftable rather than merely unusual.
  for (const type of [
    "application/x-www-form-urlencoded",
    "multipart/form-data; boundary=x",
    "text/plain",
    "application/json; charset=utf-8".replace("application/json", "application/octet-stream"),
    undefined,
  ]) {
    const headers = { origin: "http://localhost:21475" };
    if (type) headers["content-type"] = type;
    const result = checkAccess(request("POST", headers));
    assert.equal(result.ok, false, type || "(no content-type)");
    assert.equal(result.status, 415, type || "(no content-type)");
  }
});

test("a JSON content-type with parameters is accepted", () => {
  assert.equal(checkAccess(request("POST", { ...JSON_BODY, "content-type": "application/json;charset=UTF-8" })).ok, true);
  assert.equal(checkAccess(request("POST", { "content-type": "Application/JSON" })).ok, true);
});

test("look-alike JSON media types are refused", () => {
  for (const type of ["application/json-patch", "application/json-seq", "application/jsonfoo"]) {
    const result = checkAccess(request("POST", { "content-type": type }));
    assert.equal(result.ok, false, type);
    assert.equal(result.status, 415, type);
  }
});

test("a request with no browser headers at all is allowed", () => {
  // curl, a monitoring probe, or a script. The gate is a browser defence, not an auth layer.
  assert.equal(checkAccess(request("POST", JSON_BODY)).ok, true);
  assert.equal(checkAccess(request("DELETE")).ok, true);
});

test("a DELETE needs no content-type", () => {
  // It carries no body, so requiring one would break the page's own cancel button.
  assert.equal(checkAccess(request("DELETE", { origin: "http://localhost:21475" })).ok, true);
});
