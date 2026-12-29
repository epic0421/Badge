// @ts-check

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { PUBLIC_DIR, SHARED_DIR } from "../config.js";
import { applyBootState, bootState } from "./boot-state.js";
import { parseQueueView } from "../../shared/view-state.js";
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
/** True when a path contains a parent-directory segment, including an encoded one. */
/** @param {string} pathname */
export function hasParentTraversal(pathname) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return false;
  }
  return decoded.split("/").includes("..");
}

/** @param {string} pathname */
export function resolveStaticPath(pathname) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }

  if (decoded.includes("\0") || decoded.split("/").includes("..")) return null;

  const root = pickRoot(decoded);
  if (!root) return null;

  const relative = root.mount === "/" ? decoded : decoded.slice(root.mount.length - 1);

  const candidate = path.resolve(root.dir, "." + path.posix.normalize(path.posix.join("/", relative)));

  if (!isInside(root.dir, candidate)) return null;

  let real;
  try {
    real = fs.realpathSync(candidate);
  } catch {
    return null;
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
 * @param {string} [search]
 */
export function serveStatic(request, response, pathname, search = "") {
  const requested = pathname === "/" ? "/index.html" : pathname;
  const filePath = resolveStaticPath(requested);

  if (!filePath) {
    response.writeHead(404, {
      ...STRICT_SECURITY_HEADERS,
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store",
    });
    response.end("not found");
    return;
  }

  const stat = fs.statSync(filePath);
  const rewritten = filePath === NONCE_FILE;
  const etag = etagFor(stat);
  const mtimeSeconds = Math.floor(stat.mtimeMs / 1000) * 1000;
  const lastModified = new Date(mtimeSeconds).toUTCString();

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

  /** @type {Record<string, string>} */
  const headers = {
    ...STRICT_SECURITY_HEADERS,
    "content-type": CONTENT_TYPES[path.extname(filePath).toLowerCase()] || "application/octet-stream",
    "cache-control": "no-cache",
    "last-modified": lastModified,
  };
  if (!rewritten) headers.etag = etag;

  if (rewritten) {
    const nonce = crypto.randomBytes(16).toString("hex");
    let body = fs.readFileSync(filePath, "utf8").replaceAll(NONCE_MARKER, nonce);
    try {
      body = applyBootState(body, bootState(new Date(), parseQueueView(search)), nonce);
    } catch {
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
  response.on("close", () => stream.destroy());
  stream.on("error", () => response.destroy());
  stream.pipe(response);
}
