import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { resolveStaticPath, serveStatic, NONCE_MARKER } from "../../src/http/static.js";
import { PUBLIC_DIR, SHARED_DIR } from "../../src/config.js";
import { startServer } from "../helpers/server.mjs";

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
    "/../index.html",
    "/shared/../medal-links.js",
    "/shared/%2e%2e%2fmedal-links.js",
    "/%2e%2e/index.html",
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

test("the real server refuses traversal aliases before URL normalization", async () => {
  const server = await startServer();
  const { port } = new URL(server.origin);
  try {
    for (const pathname of ["/../index.html", "/shared/../medal-links.js", "/shared/%2e%2e%2fmedal-links.js", "/%2e%2e/index.html"]) {
      const status = await new Promise((resolve, reject) => {
        const request = http.request({ host: "127.0.0.1", port, path: pathname }, (response) => {
          response.resume();
          response.on("end", () => resolve(response.statusCode));
        });
        request.on("error", reject);
        request.end();
      });
      assert.equal(status, 404, pathname);
    }
  } finally {
    server.stop();
  }
});

// ---- serveStatic: revalidation makes repeat loads cheap ----

/** GETs `pathname` (with optional request headers) and returns status, headers, body length and body text. */
function get(pathname, headers = {}) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((request, response) => {
      serveStatic(request, response, new URL(request.url, "http://localhost").pathname);
    });
    server.listen(0, "127.0.0.1", () => {
      http
        .get({ host: "127.0.0.1", port: server.address().port, path: pathname, headers, connection: "close" }, (response) => {
          let size = 0;
          let body = "";
          response.setEncoding("utf8");
          response.on("data", (chunk) => {
            size += Buffer.byteLength(chunk);
            body += chunk;
          });
          response.on("end", () => {
            const { statusCode, headers: resHeaders } = response;
            server.close();
            resolve({ statusCode, headers: resHeaders, size, body });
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

test("serveStatic answers 304 to If-None-Match: *", async () => {
  // `*` means "any current representation" (RFC 9110): a client asking "has this changed since I
  // last looked, when I don't have a tag to name" gets a bodyless 304 for any file that exists.
  // The comment on etagMatches always claimed this; the comparison never matched the star.
  const wildcard = await get("/js/main.js", { "if-none-match": "*" });
  assert.equal(wildcard.statusCode, 304);
  assert.equal(wildcard.size, 0, "a 304 must not carry a body");

  // A star inside a list is a list member like any other, and the page is exempt anyway — its
  // body is rewritten per response, so it is never a 304 whatever the header says.
  const listed = await get("/js/main.js", { "if-none-match": 'W/"deadbeef-cafe", *' });
  assert.equal(listed.statusCode, 304);
  const page = await get("/", { "if-none-match": "*" });
  assert.equal(page.statusCode, 200, "the nonce'd page is still always re-sent");
});

// ---- serveStatic: the page's inline scripts are allowed by a per-response nonce ----

/** The nonce named in a CSP header, or null when the policy has none. */
function nonceOf(csp) {
  return csp?.match(/script-src 'self' 'nonce-([^']+)'/)?.[1] ?? null;
}

test("the page's inline scripts are nonce-marked and the CSP names the same nonce", async () => {
  const page = await get("/");
  assert.equal(page.statusCode, 200);
  const nonce = nonceOf(page.headers["content-security-policy"]);
  assert.ok(nonce, "the page's CSP must allow a nonce");
  assert.ok(page.body.includes(`nonce="${nonce}"`), "the served body must carry the CSP's nonce");
  assert.equal(page.body.includes(NONCE_MARKER), false, "the marker must never reach a browser");
});

test("the page's nonce is different on every load", async () => {
  const [a, b] = await Promise.all([get("/"), get("/")]);
  assert.notEqual(nonceOf(a.headers["content-security-policy"]), nonceOf(b.headers["content-security-policy"]));
});

test("the page is never a 304, because its body depends on the nonce", async () => {
  // A 304 would leave the browser holding a body whose inline scripts name the *previous*
  // response's nonce, which the new CSP forbids — the panel would quietly stop applying settings.
  const first = await get("/");
  const again = await get("/", { "if-none-match": first.headers.etag || '"anything"' });
  assert.equal(again.statusCode, 200, "the page must always be re-sent");
  assert.ok(again.size > 0);
  assert.equal(again.headers.etag, undefined, "a file etag would describe a body we never send");
});

test("content-length on the page is the length of the body actually sent", async () => {
  const page = await get("/");
  assert.equal(Number(page.headers["content-length"]), page.size);
});

test("every other file forbids inline scripts entirely", async () => {
  for (const pathname of ["/js/main.js", "/css/queue.css", "/shared/medal-links.js"]) {
    const res = await get(pathname);
    const csp = res.headers["content-security-policy"];
    assert.equal(csp.includes("unsafe-inline"), false, `${pathname} must not allow inline scripts`);
    assert.equal(nonceOf(csp), null, `${pathname} has no inline scripts, so it needs no nonce`);
    assert.match(csp, /script-src 'self';/, `${pathname} must pin script-src to this origin`);
  }
});
