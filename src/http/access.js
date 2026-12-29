// @ts-check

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
  if (origin === "null") return false;
  try {
    const url = new URL(origin);
    if (unbracket(url.hostname.toLowerCase()) !== requestHost) return false;
    if (!requestPort) return true;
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
  if ((host.match(/:/g) ?? []).length > 1) return "";
  const match = /:(\d+)$/.exec(host);
  return match ? match[1] : "";
}

/** True when `header` claims a JSON body. Absent is not JSON. */
/** @param {string | undefined} header */
function contentIsJson(header) {
  if (!header) return false;
  return /^\s*application\/json\s*(?:;|$)/i.test(header);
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
