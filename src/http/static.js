// Serves the files in public/, plus shared/ which the browser imports directly.

import fs from "node:fs";
import path from "node:path";
import { PUBLIC_DIR, SHARED_DIR } from "../config.js";

// Two roots because the link-parsing rules in shared/ must be the same code on both ends.
// Everything else the browser loads lives in public/.
//
// `mount` is the url prefix each root is served under. shared/ is mounted at /shared/ rather
// than merged into the root, so the import map in index.html ("@shared/" → "/shared/") lines
// up with the file layout on disk.
const ROOTS = [
  { mount: "/", dir: PUBLIC_DIR },
  { mount: "/shared/", dir: SHARED_DIR },
];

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

  // Strip the mount prefix so the rest of the path is relative to the directory itself.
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
function pickRoot(pathname) {
  const sorted = [...ROOTS].sort((a, b) => b.mount.length - a.mount.length);
  return sorted.find(({ mount }) => mount === "/" || pathname.startsWith(mount)) ?? null;
}

function isInside(root, target) {
  const relative = path.relative(root, target);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

/**
 * A weak entity tag from the file's size and modification time. Cheap to compute (no read), and
 * changes whenever the file is rewritten — which is all revalidation needs. Weak (`W/`) because
 * two files with the same size and mtime are interchangeable for caching purposes.
 */
function etagFor(stat) {
  return `W/"${stat.size.toString(16)}-${Math.round(stat.mtimeMs).toString(16)}"`;
}

/**
 * True if `ifNoneMatch` (a client's If-None-Match header) matches `etag`. Handles "*" and a
 * comma-separated list, and compares the opaque tags ignoring the strong/weak marker, which is
 * what RFC 9110 requires for If-None-Match.
 */
function etagMatches(ifNoneMatch, etag) {
  const wanted = etag.replace(/^W\//, "");
  return ifNoneMatch.split(",").some((candidate) => candidate.trim().replace(/^W\//, "") === wanted);
}

export function serveStatic(request, response, pathname) {
  const requested = pathname === "/" ? "/index.html" : pathname;
  const filePath = resolveStaticPath(requested);

  if (!filePath) {
    response.writeHead(404, { "content-type": "text/plain; charset=utf-8", "x-content-type-options": "nosniff" });
    response.end("not found");
    return;
  }

  const stat = fs.statSync(filePath);
  const etag = etagFor(stat);
  // HTTP dates have one-second resolution, so truncate mtime to match what we advertise — and
  // compare against the same truncated value, or a file touched mid-second would look newer
  // than the date we just sent and never get a 304.
  const mtimeSeconds = Math.floor(stat.mtimeMs / 1000) * 1000;
  const lastModified = new Date(mtimeSeconds).toUTCString();

  // Conditional request: the browser already has a copy and is asking whether it's still good.
  // If-None-Match wins over If-Modified-Since when both are present (RFC 9110). A 304 carries
  // the validators but no body, so the browser reuses what it has — the whole point of keeping
  // `no-cache` below: always revalidate, but revalidate cheaply.
  const ifNoneMatch = request.headers["if-none-match"];
  const ifModifiedSince = request.headers["if-modified-since"];
  const notModified = ifNoneMatch
    ? etagMatches(ifNoneMatch, etag)
    : ifModifiedSince
      ? mtimeSeconds <= Date.parse(ifModifiedSince)
      : false;

  if (notModified) {
    response.writeHead(304, { etag, "last-modified": lastModified, "cache-control": "no-cache" });
    response.end();
    return;
  }

  response.writeHead(200, {
    "content-type": CONTENT_TYPES[path.extname(filePath).toLowerCase()] || "application/octet-stream",
    // no-cache: revalidate every load, so a redeploy shows up on the next refresh without
    // the user having to hard-reload. The ETag/Last-Modified above make that revalidation a
    // bodyless 304 for anything the browser already holds.
    "cache-control": "no-cache",
    etag,
    "last-modified": lastModified,
    "x-content-type-options": "nosniff",
  });

  const stream = fs.createReadStream(filePath);
  // A client that hangs up mid-file would otherwise leave the fd open until GC.
  response.on("close", () => stream.destroy());
  stream.on("error", () => response.destroy());
  stream.pipe(response);
}
