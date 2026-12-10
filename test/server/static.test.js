import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { resolveStaticPath, serveStatic } from "../../src/http/static.js";
import { PUBLIC_DIR, SHARED_DIR } from "../../src/config.js";

/** resolveStaticPath must return a real file inside a root, or null. */
function served(pathname) {
  const real = resolveStaticPath(pathname);
  return real ? path.relative(path.dirname(PUBLIC_DIR), real) : null;
}

test("serves ordinary files from both roots", () => {
  assert.equal(resolveStaticPath("/index.html"), path.join(PUBLIC_DIR, "index.html"));
  assert.equal(resolveStaticPath("/js/main.js"), path.join(PUBLIC_DIR, "js", "main.js"));
  assert.equal(resolveStaticPath("/shared/medal-links.js"), path.join(SHARED_DIR, "medal-links.js"));
});

test("traversal out of the root is refused", () => {
  for (const pathname of [
    "/../server.js",
    "/js/../../server.js",
    "/%2e%2e/server.js",
    "/%252e%252e/server.js",
    "/..%2fserver.js",
    "/shared/../server.js",
  ]) {
    assert.equal(resolveStaticPath(pathname), null, `${pathname} should not resolve`);
  }
});

test("the shared mount only serves from shared/", () => {
  // "/shared/.." must not land in public/, and public/ must not be reachable as "/shared/…".
  assert.equal(resolveStaticPath("/shared/../index.html"), null);
  assert.equal(resolveStaticPath("/shared/js/main.js"), null);
  assert.equal(resolveStaticPath("/shared"), null);
});

test("a sibling directory sharing the root's name is not inside it", () => {
  // "/app/public" is a string prefix of "/app/public-secret", which is why containment is
  // checked with path.relative rather than startsWith.
  const sibling = path.join(path.dirname(PUBLIC_DIR), "public-secret");
  fs.mkdirSync(sibling, { recursive: true });
  const planted = path.join(sibling, "leak.txt");
  fs.writeFileSync(planted, "secret");
  try {
    assert.equal(resolveStaticPath("/../public-secret/leak.txt"), null);
  } finally {
    fs.rmSync(planted, { force: true });
    fs.rmdirSync(sibling);
  }
});

test("a malformed percent-escape is a miss, not a crash", () => {
  // decodeURIComponent throws URIError on "%zz"; that used to surface as a 500.
  assert.equal(resolveStaticPath("/%zz"), null);
  assert.equal(resolveStaticPath("/%E0%A4%A"), null);
});

test("NUL bytes are refused", () => {
  assert.equal(resolveStaticPath("/index.html%00.css"), null);
  assert.equal(resolveStaticPath("/index.html\0"), null);
});

test("a symlink planted in the root cannot escape it", () => {
  const target = path.join(os.tmpdir(), `medal-symlink-target-${process.pid}.txt`);
  fs.writeFileSync(target, "outside");
  const link = path.join(PUBLIC_DIR, `__test-link-${process.pid}`);
  fs.symlinkSync(target, link);
  try {
    assert.equal(resolveStaticPath(`/${path.basename(link)}`), null);
  } finally {
    fs.rmSync(link, { force: true });
    fs.rmSync(target, { force: true });
  }
});

test("directories and missing files are refused", () => {
  assert.equal(resolveStaticPath("/js"), null);
  assert.equal(resolveStaticPath("/does-not-exist.js"), null);
});

// ---- serveStatic: revalidation makes repeat loads cheap ----

/** GETs `pathname` (with optional request headers) and returns status, headers and body length. */
function get(pathname, headers = {}) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((request, response) => {
      serveStatic(request, response, new URL(request.url, "http://localhost").pathname);
    });
    server.listen(0, "127.0.0.1", () => {
      http
        .get({ host: "127.0.0.1", port: server.address().port, path: pathname, headers, connection: "close" }, (response) => {
          let size = 0;
          response.on("data", (chunk) => (size += chunk.length));
          response.on("end", () => {
            const { statusCode, headers: resHeaders } = response;
            server.close();
            resolve({ statusCode, headers: resHeaders, size });
          });
        })
        .on("error", (error) => {
          server.close();
          reject(error);
        });
    });
  });
}

test("serveStatic sends an ETag and Last-Modified with the file", async () => {
  const first = await get("/js/main.js");
  assert.equal(first.statusCode, 200);
  assert.ok(first.headers.etag, "expected an etag");
  assert.ok(first.headers["last-modified"], "expected a last-modified date");
  assert.ok(first.size > 0, "a fresh load carries the body");
});

test("serveStatic answers 304 with no body when If-None-Match matches", async () => {
  const first = await get("/js/main.js");
  const again = await get("/js/main.js", { "if-none-match": first.headers.etag });
  assert.equal(again.statusCode, 304);
  assert.equal(again.size, 0, "a 304 must not carry a body");
  assert.equal(again.headers.etag, first.headers.etag, "the validator must be echoed back");
});

test("serveStatic answers 304 when If-Modified-Since is current", async () => {
  const first = await get("/js/main.js");
  const again = await get("/js/main.js", { "if-modified-since": first.headers["last-modified"] });
  assert.equal(again.statusCode, 304);
  assert.equal(again.size, 0);
});

test("serveStatic serves the file when the validators don't match", async () => {
  const stale = await get("/js/main.js", { "if-none-match": 'W/"deadbeef-cafe"' });
  assert.equal(stale.statusCode, 200);
  assert.ok(stale.size > 0);
});
