// @ts-check
// The cross-site gate: decides whether a *browser on another site* is allowed to make this
// request, which is a different question from "is this a Host we recognise".
//
// The Host check in server.js is what stops DNS rebinding, but it cannot stop a page at `evil.test`
// from simply fetching `http://localhost:21475/download` — that request's Host is legitimately
// `localhost`, so it passes. Without a gate, any site the user visits can start saves into the output
// folder, start profile scrapes, or stop jobs in flight.
//
// Three headers answer the real question:
//
//   `Origin`          — which site the browser says the request came from. Sent on every
//                       cross-origin request and on every `POST`/`DELETE` a browser makes,
//                       including a plain HTML form post — the request this gate exists to stop.
//   `Sec-Fetch-Site`  — the browser's own verdict on the relationship: `same-origin`,
//                       `same-site`, `cross-site`, `cross-origin`, or `none` (an address bar
//                       navigation or a native client). Fetch Metadata; supported by every current
//                       browser.
//   `content-type`    — a form post can only ever be `application/x-www-form-urlencoded`,
//                       `multipart/form-data` or `text/plain`. Requiring `application/json` is
//                       what makes a cross-origin `POST` *uncraftable* rather than merely
//                       discouraged, and it's the one thing a cross-site attacker cannot override.
//
// A request that carries none of the first two is not from a browser: `curl`, a monitoring probe,
// or a script. Those are allowed, and the API docs show them — the gate is a browser defence, not
// an authentication layer (see docs/security.md, "What this does not do").

import { hostWithoutPort } from "./helpers.js";

/** Methods that change server state, and so need a same-origin browser to have sent them. */
const UNSAFE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/** `content-type` values a cross-origin form is allowed to produce. None of them are JSON. */
const FORM_CONTENT_TYPES = /^(application\/x-www-form-urlencoded|multipart\/form-data|text\/plain)\b/i;

/**
 * `[::1]` -> `::1`. A URL's `hostname` keeps an IPv6 address's brackets, while `hostWithoutPort`
 * strips a Host header's, so comparing the two raw means `::1` never equals `[::1]` and every write
 * from an IPv6 page is refused.
 */
/** @param {string} host */
function unbracket(host) {
  return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}

/**
 * True when `origin` names this server.
 *
 * The hostname is always compared. The *port* is compared only when the request's `Host` carried one,
 * which is what makes both the direct and the proxied install work:
 *
 *   - Reached directly at `http://localhost:21475`, the Host is `localhost:21475` and the Origin is
 *     `http://localhost:21475`, so both have to agree — otherwise a second app the user also runs on
 *     `localhost:3000` passes this test and can drive Badge from that page.
 *   - Behind a TLS-terminating proxy, nginx forwards the browser's `Host` *without* a port
 *     (`badge.example.lan`) while the Origin is `https://badge.example.lan`. Insisting on a port
 *     there would reject a correctly configured remote install, so a Host with no port means the port
 *     isn't this server's to check.
 *
 * The Host has already been allow-listed by the time this runs, so this is a same-*origin* check
 * layered on top of a same-*host* one, not a second line of the same defence.
 */
/**
 * @param {string} origin
 * @param {string} requestHost
 * @param {string} requestPort
 */
function originIsThisServer(origin, requestHost, requestPort) {
  if (!origin || !requestHost) return false;
  // A browser sends the literal string "null" for an opaque origin (a `file://` page, a sandboxed
  // iframe). Nothing legitimate here ever does, and it is exactly what a hostile embedding produces.
  if (origin === "null") return false;
  try {
    const url = new URL(origin);
    if (unbracket(url.hostname.toLowerCase()) !== requestHost) return false;
    // A Host that names no port is a proxy that stripped it, so the port isn't this server's to check.
    // The hole this leaves is closed elsewhere: the relaxation only matters for a request the browser
    // can send without a preflight, and every mutating endpoint refuses a non-JSON content-type with
    // 415 — and `application/json` always forces the preflight, which this server never answers.
    if (!requestPort) return true;
    // `URL.port` is "" for a scheme's default port, so `https://badge.example.lan` and
    // `https://badge.example.lan:443` are the same origin and both read as "". A client that spelled
    // the default out in the Host (`localhost:80`) has to be treated as the same origin too.
    if (url.port === requestPort) return true;
    return url.port === "" && requestPort === (url.protocol === "https:" ? "443" : "80");
  } catch {
    return false;
  }
}

/**
 * The port the request's `Host` header named, or "" when it named none.
 *
 * Read off the raw header rather than from the parsed URL, because the URL here is always built with
 * `http://localhost` as its base, so its port is the base's — not the request's.
 */
/** @param {string | undefined} header */
function hostPort(header) {
  const host = String(header ?? "").toLowerCase().trim();
  const bracketed = /^\[[^\]]*\]:(\d+)$/.exec(host);
  if (bracketed) return bracketed[1];
  if ((host.match(/:/g) ?? []).length > 1) return ""; // a bare IPv6 address, which has no port
  const match = /:(\d+)$/.exec(host);
  return match ? match[1] : "";
}

/** True when `header` claims a JSON body. Absent is not JSON. */
/** @param {string | undefined} header */
function contentIsJson(header) {
  if (!header) return false;
  return /^\s*application\/json\b/i.test(header);
}

/**
 * `{ ok: true }`, or the refusal with the status and the sentence to answer with.
 *
 * Written as a typedef rather than left to inference: without it both branches read back as
 * `{ ok: boolean }`, so a caller testing `!access.ok` gets no narrowing and reaches for `status`
 * on a shape that doesn't have one.
 *
 * @typedef {{ ok: true } | { ok: false, status: number, message: string, reason: string }} AccessVerdict
 */

/**
 * Decides one request. Returns `{ ok: true }`, or `{ ok: false, status, message, reason }` with
 * wording short enough to show the user directly — the page puts a non-OK body straight in its
 * status line.
 *
 * `request.headers.host` is expected to have passed the Host allow-list already; this function
 * only ever compares against it, never decides whether it is acceptable.
 *
 * @param {import("node:http").IncomingMessage} request
 * @returns {AccessVerdict}
 */
export function checkAccess(request) {
  if (!UNSAFE_METHODS.has(request.method ?? "")) return { ok: true };

  const host = hostWithoutPort(request.headers.host);
  const port = hostPort(request.headers.host);
  const origin = request.headers.origin;
  const secFetchSite = request.headers["sec-fetch-site"];

  if (origin !== undefined) {
    if (!originIsThisServer(origin, host, port)) {
      return {
        ok: false,
        status: 403,
        message: "Refused: this request came from another website.",
        reason: `origin ${origin} is not this server (${host})`,
      };
    }
  } else if (secFetchSite !== undefined) {
    // No Origin (a same-origin `GET`-style request, or a browser that omitted it) but the browser
    // did tell us where the request came from.
    const site = String(secFetchSite).toLowerCase();
    if (site === "cross-site" || site === "cross-origin") {
      return {
        ok: false,
        status: 403,
        message: "Refused: this request came from another website.",
        reason: `sec-fetch-site: ${site}`,
      };
    }
  }

  // A JSON-only body is required for anything that carries one: a cross-origin form post can never
  // claim to be JSON, so this check survives even if a future browser changes what it sends where.
  // `PUT` is here for the same reason as `POST` — a form post can look like any method but a JSON one.
  // `PATCH` is deliberately absent: no route answers it today, so a PATCH is refused `405` by the
  // router before its body is ever read, and a check here would be unreachable. A future PATCH route
  // has to be added to this list at the same time — the gap only bites then.
  if (request.method === "POST" || request.method === "PUT") {
    const type = request.headers["content-type"];
    if (!contentIsJson(type)) {
      return {
        ok: false,
        status: 415,
        message: "This endpoint takes a JSON body (content-type: application/json).",
        reason: FORM_CONTENT_TYPES.test(String(type ?? "")) ? `form content-type: ${type}` : `content-type: ${type || "(none)"}`,
      };
    }
  }

  return { ok: true };
}
