// @ts-check
// Serves the files in public/, plus shared/ which the browser imports directly.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { PUBLIC_DIR, SHARED_DIR } from "../config.js";
import { applyBootState } from "./boot-state.js";
import { contentSecurityPolicy, STRICT_SECURITY_HEADERS } from "./security-headers.js";

/**
 * The one file that is edited on its way out, and the marker it carries.
 *
 * index.html carries inline scripts, so its CSP needs a nonce that matches them; the nonce is
 * minted per response, so it can't be in the file on disk.
 * Everything else is streamed untouched.
 *
 * Compared by resolved path, not by suffix or content-type: a file someone drops into public/ must
 * not be able to claim a nonce by calling itself "index.html" in a subdirectory.
 */
const NONCE_FILE = path.join(PUBLIC_DIR, "index.html");
export const NONCE_MARKER = "%%CSP_NONCE%%";

// Two roots because the link-parsing rules in shared/ must be the same code on both ends.
// Everything else the browser loads lives in public/.
//
// `mount` is the url prefix each root is served under. shared/ is mounted at /shared/ rather
// than merged into the root, so the import map in index.html ("@shared/" → "/shared/") lines
// up with the file layout on disk.
// Sorted longest-mount-first once, here, rather than on every request: the longest matching prefix
// wins, and the list never changes after load.
const ROOTS = [
  { mount: "/", dir: PUBLIC_DIR },
  { mount: "/shared/", dir: SHARED_DIR },
].sort((a, b) => b.mount.length - a.mount.length);

/** @type {Record<string, string>} */
const CONTENT_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};

/**
 * The file on disk for `pathname`, or null if there isn't a servable one.
 *
 * The url picks exactly one root by its mount prefix (longest match wins), then three things
 * have to hold:
 *   - the path stays inside that root (no "/../server.js", no "/%2e%2e/", no climbing out of
 *     "/shared/" into "public/"),
 *   - the resolved path is a real file, with symlinks followed,
 *   - and it is still inside the root *after* following those symlinks, so a link planted in
 *     public/ can't point at /etc/passwd.
 */
/** @param {string} pathname */
export function resolveStaticPath(pathname) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null; // a malformed escape like "%zz" is a bad request, not a crash
  }

  if (decoded.includes("\0")) return null;

  const root = pickRoot(decoded);
  if (!root) return null;

  const relative = root.mount === "/" ? decoded : decoded.slice(root.mount.length - 1);

  // path.resolve (rather than join) normalises ".." away before we compare, so the containment
  // check below sees the real destination rather than the typed one.
  const candidate = path.resolve(root.dir, "." + path.posix.normalize(path.posix.join("/", relative)));

  // Compare with relative() rather than startsWith(): "/app/public" is a prefix of
  // "/app/public-secret", but relative() would say "../public-secret/…".
  if (!isInside(root.dir, candidate)) return null;

  let real;
  try {
    real = fs.realpathSync(candidate);
  } catch {
    return null; // doesn't exist (or isn't reachable)
  }

  if (!fs.statSync(real).isFile() || !isInside(root.dir, real)) return null;
  return real;
}

/** The root whose mount prefix matches `pathname`, longest prefix first. */
/** @param {string} pathname */
function pickRoot(pathname) {
  return ROOTS.find(({ mount }) => mount === "/" || pathname.startsWith(mount)) ?? null;
}

/**
 * @param {string} root
 * @param {string} target
 */
function isInside(root, target) {
  const relative = path.relative(root, target);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

/**
 * A weak entity tag from the file's size and modification time. Cheap to compute (no read), and
 * changes whenever the file is rewritten — which is all revalidation needs. Weak (`W/`) because
 * two files with the same size and mtime are interchangeable for caching purposes.
 */
/** @param {import("node:fs").Stats} stat */
function etagFor(stat) {
  return `W/"${stat.size.toString(16)}-${Math.round(stat.mtimeMs).toString(16)}"`;
}

/**
 * True if `ifNoneMatch` (a client's If-None-Match header) matches `etag`. Handles "*" and a
 * comma-separated list, and compares the opaque tags ignoring the strong/weak marker, which is
 * what RFC 9110 requires for If-None-Match.
 *
 * `*` matches any current representation, so a client that asks "304 if this exists at all" gets a
 * 304 rather than the whole body — it has to be tested before the tag comparison, since no tag
 * equals it.
 */
/**
 * @param {string} ifNoneMatch
 * @param {string} etag
 */
function etagMatches(ifNoneMatch, etag) {
  const wanted = etag.replace(/^W\//, "");
  return ifNoneMatch.split(",").some((/** @type {string} */ candidate) => {
    const tag = candidate.trim().replace(/^W\//, "");
    return tag === "*" || tag === wanted;
  });
}

/**
 * @param {import("node:http").IncomingMessage} request
 * @param {import("node:http").ServerResponse} response
 * @param {string} pathname
 */
export function serveStatic(request, response, pathname) {
  const requested = pathname === "/" ? "/index.html" : pathname;
  const filePath = resolveStaticPath(requested);

  if (!filePath) {
    // `no-store` because a 404 is heuristically cacheable, and this one is for a path that may well
    // exist after the next deploy — a cached refusal would outlive the fix it was standing in for.
    response.writeHead(404, {
      ...STRICT_SECURITY_HEADERS,
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store",
    });
    response.end("not found");
    return;
  }

  const stat = fs.statSync(filePath);
  // The page's body depends on a per-response nonce, so the file's own etag doesn't describe what
  // we send. Revalidating it would let a browser keep an old body and run its inline import map
  // against a nonce the CSP doesn't list — the page would silently stop booting. So
  // this one file always gets a fresh body.
  const rewritten = filePath === NONCE_FILE;
  const etag = etagFor(stat);
  // HTTP dates have one-second resolution, so truncate mtime to match what we advertise — and
  // compare against the same truncated value, or a file touched mid-second would look newer
  // than the date we just sent and never get a 304.
  const mtimeSeconds = Math.floor(stat.mtimeMs / 1000) * 1000;
  const lastModified = new Date(mtimeSeconds).toUTCString();

  // If-None-Match wins over If-Modified-Since when both are present (RFC 9110). A 304 carries the
  // validators but no body, so the browser reuses what it has.
  const ifNoneMatch = request.headers["if-none-match"];
  const ifModifiedSince = request.headers["if-modified-since"];
  const notModified = !rewritten &&
    (ifNoneMatch
      ? etagMatches(ifNoneMatch, etag)
      : ifModifiedSince
        ? mtimeSeconds <= Date.parse(ifModifiedSince)
        : false);

  if (notModified) {
    response.writeHead(304, { ...STRICT_SECURITY_HEADERS, etag, "last-modified": lastModified, "cache-control": "no-cache" });
    response.end();
    return;
  }

  // Set here rather than left to server.js so a file's policy is right wherever the handler runs.
  // server.js sets the same strict value first for every request; writeHead replaces it by name.
  /** @type {Record<string, string>} */
  const headers = {
    ...STRICT_SECURITY_HEADERS,
    "content-type": CONTENT_TYPES[path.extname(filePath).toLowerCase()] || "application/octet-stream",
    // no-cache: revalidate every load, so a redeploy shows up on the next refresh without
    // the user having to hard-reload. The ETag/Last-Modified above make that revalidation a
    // bodyless 304 for anything the browser already holds.
    "cache-control": "no-cache",
    "last-modified": lastModified,
  };
  if (!rewritten) headers.etag = etag;

  if (rewritten) {
    // Minted here rather than in server.js because this is the only place that knows the request
    // resolved to *the* index.html — the header and the body have to agree, and matching on the
    // url in server.js would have to repeat the traversal-safe resolution to be as strict.
    //
    // Hex, not base64: a base64 nonce can contain '+' or '/', and the CSP nonce parser rejects
    // those, so the inline scripts get blocked even though the header and the attribute match.
    const nonce = crypto.randomBytes(16).toString("hex");
    // Small enough to hold in memory (a few KB), and it must be, since the length has to be
    // correct after the substitution rather than taken from the file's stat.
    let body = fs.readFileSync(filePath, "utf8").replaceAll(NONCE_MARKER, nonce);
    // The queue, the draft and the settings go in too, so the first paint is the settled page. A
    // store that can't be read is not a reason to fail the request: the page still loads, just empty.
    try {
      body = applyBootState(body);
    } catch {
      /* leave the shipped markup alone */
    }
    response.writeHead(200, {
      ...headers,
      "content-length": Buffer.byteLength(body),
      "content-security-policy": contentSecurityPolicy(nonce),
    });
    response.end(body);
    return;
  }

  response.writeHead(200, headers);
  const stream = fs.createReadStream(filePath);
  // A client that hangs up mid-file would otherwise leave the fd open until GC.
  response.on("close", () => stream.destroy());
  stream.on("error", () => response.destroy());
  stream.pipe(response);
}
