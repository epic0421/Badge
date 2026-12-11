// Who a request is for: the cookie that says "this browser", and nothing more.
//
// The collection is per-browser, so the server needs a way to tell one browser's page from another's
// — a reload and a second tab must find the same grid, and a second browser on the same machine must
// not. A random id in a cookie is the smallest thing that does that: no login, no account, nothing
// for the user to do.
//
// The flags are the interesting part, and they're load-bearing rather than hygiene:
//
//   `HttpOnly`      — the page never needs to read the id, only carry it. So a cross-site script
//                     (there is no injection point today, but that's the point of defence in depth)
//                     can't exfiltrate it.
//   `SameSite=Strict` — the browser withholds it from *every* cross-site request. That makes the
//                     collection unreachable from another website outright: an attacker's page
//                     posting to this server isn't even telling the server *which* collection to
//                     overwrite, because it isn't sending the id that would answer that.
//   `Path=/`        — every API path needs it; scoping it to `/collection` would mean the download
//                     and status routes can't tell who they're talking to.
//
// No `Secure` flag, because the default install is plain `http://localhost` and a `Secure` cookie
// would simply never be stored. Behind a TLS-terminating proxy this is one of the things to add —
// noted in docs/security.md rather than silently assumed.

import crypto from "node:crypto";

export const CLIENT_COOKIE = "badge_client";

/** The shape this module issues, and the only shape it will accept back. */
const CLIENT_ID = /^[0-9a-f]{32}$/;

/** 16 random bytes, hex. Unguessable, so a page can't aim at someone else's collection. */
export function newClientId() {
  return crypto.randomBytes(16).toString("hex");
}

export function isClientId(value) {
  return typeof value === "string" && CLIENT_ID.test(value);
}

/**
 * The id in this request's cookies, or "" when there isn't a usable one.
 *
 * Anything that isn't the exact shape we issue is ignored rather than trusted: a page can set
 * `document.cookie` for its own origin, and a stale or hand-made value must never be treated as an
 * identity. Ignoring it means the caller issues a fresh one, which is both safe and self-healing.
 */
export function readClientId(request) {
  const header = request.headers?.cookie;
  if (typeof header !== "string" || !header) return "";

  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() !== CLIENT_COOKIE) continue;
    const value = part.slice(eq + 1).trim();
    if (isClientId(value)) return value;
    // A present-but-bogus id is the same as none: keep looking in case a second cookie was set on a
    // wider path, and fall through to issuing a new one if not.
  }
  return "";
}

/**
 * The `Set-Cookie` value that adopts `id`.
 *
 * No `Expires`/`Max-Age`, so it's a session cookie: it survives reloads and new tabs, and dies when
 * the browser closes. That matches what a collection is — a working list for this sitting-down, not a
 * permanent record — and it means a shared machine doesn't keep somebody's clip list after them.
 */
export function clientCookie(id) {
  return `${CLIENT_COOKIE}=${id}; Path=/; HttpOnly; SameSite=Strict`;
}
