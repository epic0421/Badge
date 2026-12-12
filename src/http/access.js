// The cross-site gate: decides whether a *browser on another site* is allowed to make this
// request, which is a different question from "is this a Host we recognise".
//
// The Host check in server.js answers which server the client thinks it's talking to, and that is
// what stops DNS rebinding. It cannot stop a page at `evil.test` from simply fetching
// `http://localhost:21475/download` — the Host header on that request is legitimately `localhost`,
// so it passes. Without a gate, any site the user visits can start saves into the output folder,
// start profile scrapes, or stop jobs in flight.
//
// Three headers answer the real question:
//
//   `Origin`          — which site the browser says the request came from. Sent on every
//                       cross-origin request and on every `POST`/`DELETE` a browser makes,
//                       including a plain HTML form post, which is the request this gate exists
//                       to stop.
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

/** Methods that change server state, and so need a same-origin browser to have sent them. */
const UNSAFE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/** `content-type` values a cross-origin form is allowed to produce. None of them are JSON. */
const FORM_CONTENT_TYPES = /^(application\/x-www-form-urlencoded|multipart\/form-data|text\/plain)\b/i;

/**
 * `[::1]` -> `::1`. A URL's `hostname` keeps the brackets that wrap an IPv6 address, because they're
 * what tell `http://[::1]:21475` where the host ends and the port begins — but a Host header's
 * brackets are stripped below, so comparing the two raw means `::1` never equals `[::1]` and every
 * write from an IPv6 page is refused. Both sides go through this.
 */
function unbracket(host) {
  return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}

/**
 * The hostname a request arrived for, without its port — the same normalisation the Host check
 * uses, so the two agree about what "this server" is called.
 */
function hostWithoutPort(header) {
  if (!header) return "";
  const host = header.toLowerCase().trim();
  const bracketed = /^\[([^\]]*)\](?::\d+)?$/.exec(host);
  if (bracketed) return bracketed[1];
  return host.replace(/:\d+$/, "");
}

/**
 * True when `origin` names this server.
 *
 * Only the hostname is compared. Behind a TLS-terminating reverse proxy the browser's Origin is
 * `https://badge.example.lan` while the forwarded Host is `badge.example.lan` (nginx passes it
 * without a port), so requiring the scheme and port to match too would reject a correctly
 * configured remote install. The Host has already been allow-listed by the time this runs, so
 * matching its name is enough to establish the request is same-site.
 */
function originIsThisServer(origin, requestHost) {
  if (!origin || !requestHost) return false;
  // A browser sends the literal string "null" for an opaque origin (a `file://` page, a sandboxed
  // iframe). Nothing legitimate here ever does, and it is exactly what a hostile embedding produces.
  if (origin === "null") return false;
  try {
    return unbracket(new URL(origin).hostname.toLowerCase()) === requestHost;
  } catch {
    return false;
  }
}

/** True when `header` claims a JSON body. Absent is not JSON. */
function contentIsJson(header) {
  if (!header) return false;
  return /^\s*application\/json\b/i.test(header);
}

/**
 * Decides one request. Returns `{ ok: true }`, or `{ ok: false, status, message, reason }` with
 * wording short enough to show the user directly — the page puts a non-OK body straight in its
 * status line.
 *
 * `request.headers.host` is expected to have passed the Host allow-list already; this function
 * only ever compares against it, never decides whether it is acceptable.
 */
export function checkAccess(request) {
  if (!UNSAFE_METHODS.has(request.method)) return { ok: true };

  const host = hostWithoutPort(request.headers.host);
  const origin = request.headers.origin;
  const secFetchSite = request.headers["sec-fetch-site"];

  if (origin !== undefined) {
    if (!originIsThisServer(origin, host)) {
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

  // A JSON-only body is required for anything that carries one. This is the check that survives
  // even if a future browser changes what it sends where, because a cross-origin form post can
  // never claim to be JSON. (`PUT` is here for the same reason as `POST` — the draft write carries a
  // body, and a form post can be made to look like any method except a JSON one.)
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
