// Badge server. Run `node server.js` (Node 26+, no deps), then open http://localhost:21475.
//
// Routes live in src/router.js: POST /metadata, POST /profile, POST /search, POST /sizes,
// POST /resolve, POST /download, GET /proxy, and GET /* for the static files.
// This file only owns the socket-level concerns — timeouts, headers, shutdown — so the routing
// table stays readable.

import http from "node:http";
import { createRoutes } from "./src/router.js";
import { handleMetadata } from "./src/routes/clips.js";
import { handleProfile, handleProfileStatus, handleProfileCancel } from "./src/routes/profile.js";
import { handleSearch } from "./src/routes/search.js";
import { handleSizes } from "./src/routes/sizes.js";
import { handleResolve } from "./src/routes/resolve.js";
import { handleProxy } from "./src/routes/proxy.js";
import { handleDownload, handleDownloadStatus, handleDownloadCancel } from "./src/routes/download.js";
import { serveStatic } from "./src/http/static.js";
import { isIpLiteral } from "./src/http/helpers.js";
import { PORT } from "./src/config.js";

// A request that never finishes — a client that sends headers and then stops — would hold one
// of the process's file descriptors open forever. These caps are generous enough that a real
// browser on a real network never notices them; they only catch sockets that have gone dead.
const HEADERS_TIMEOUT_MS = 15_000;
// Not the whole download: this is the time to *start* sending the body, and Node's
// serverTimeout resets on activity. A multi-gigabyte clip is served by the streaming
// handlers, which keep the socket busy, so this only bites a handler that hangs.
const REQUEST_TIMEOUT_MS = 120_000;
const KEEP_ALIVE_TIMEOUT_MS = 10_000;
// A request line plus headers. Medal links are long, but nothing legitimate needs more.
const MAX_HEADER_BYTES = 32 * 1024;

/**
 * Requests must arrive with a Host we can account for. Without this, a page on any site the
 * user visits can point a `<video>` or `fetch` at `http://localhost:21475/proxy?url=…` and
 * drive the server as an open proxy — the browser sends whatever Host the attacker's DNS
 * resolves to, so the only defence is to reject hosts we didn't expect.
 *
 * IP literals and "localhost" are always accepted: that's how a local server is reached, and
 * neither can be the rebinding trick. In a DNS-rebinding attack the browser is told to talk to
 * the attacker's own domain, so the Host header reads `evil.test:21475` even though the address
 * resolved to 127.0.0.1 — which is exactly what this check catches.
 *
 * Set ALLOWED_HOSTS to add the names you actually use, once the server is reachable from
 * a network.
 */
const ALLOWED_HOSTS = new Set(
  (process.env.ALLOWED_HOSTS || "")
    .split(",")
    .map((host) => host.trim().toLowerCase())
    .filter(Boolean),
);

function hostIsAllowed(header) {
  if (!header) return false;
  // "host:port" is the normal shape; strip it before matching the allow-list.
  const host = header.toLowerCase().replace(/:\d+$/, "");
  if (ALLOWED_HOSTS.has(host)) return true;
  // A request that reached us by address, or by the loopback name, is one the user aimed at
  // this machine deliberately.
  return host === "localhost" || isIpLiteral(host);
}

/**
 * Headers every response carries. Defence in depth rather than the main line: the app builds
 * its DOM with textContent and never evals, so there's no injection point to close today —
 * but a fixed CSP means a future mistake gets caught in the console instead of in production,
 * and they cost nothing.
 */
const SECURITY_HEADERS = {
  // 'unsafe-inline' is required by the two boot scripts in index.html that paint the Advanced
  // panel before the module loads (they exist to avoid a visible flash on reload). Everything
  // else is locked to this origin.
  "content-security-policy": [
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline'",
    "style-src 'self'",
    // Thumbnails come from Medal's CDN, so they have to be allowed by host.
    "img-src 'self' data: https://*.medal.tv",
    "connect-src 'self'",
    "media-src 'self'",
    "object-src 'none'",
    "frame-ancestors 'none'",
    "base-uri 'self'",
  ].join("; "),
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "permissions-policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
  // Only meaningful over https; harmless over http, and correct the moment this sits behind
  // a TLS-terminating proxy.
  "cross-origin-opener-policy": "same-origin",
};

const routes = createRoutes({
  handleMetadata,
  handleProfile,
  handleProfileStatus,
  handleProfileCancel,
  handleSearch,
  handleSizes,
  handleResolve,
  handleProxy,
  handleDownload,
  handleDownloadStatus,
  handleDownloadCancel,
  serveStatic,
});

const server = http.createServer(
  {
    headersTimeout: HEADERS_TIMEOUT_MS,
    requestTimeout: REQUEST_TIMEOUT_MS,
    keepAliveTimeout: KEEP_ALIVE_TIMEOUT_MS,
    maxHeaderSize: MAX_HEADER_BYTES,
    // A clip download is a long-lived response; Node's default 300s server timeout would cut
    // one off, so it's disabled here and the streaming handlers police their own stalls.
    serverTimeout: 0,
  },
  async (request, response) => {
    // Applied before any handler can write, so even a 404 carries them.
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) response.setHeader(name, value);

    if (!hostIsAllowed(request.headers.host)) {
      response.writeHead(400, { "content-type": "text/plain; charset=utf-8" });
      response.end("bad host");
      return;
    }

    let url;
    try {
      // The host is only used to resolve a relative path; the request line is always absolute.
      url = new URL(request.url, "http://localhost");
    } catch {
      response.writeHead(400, { "content-type": "text/plain; charset=utf-8" });
      response.end("bad request");
      return;
    }

    await routes.dispatch(request, response, url);
  },
);

// A socket that has stopped mid-request (a browser tab closed during a download) is the
// common case, not an error, so it's ignored rather than logged.
server.on("clientError", (error, socket) => {
  if (socket.writable) socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
});

server.listen(PORT, () => {
  console.log(`Badge running at http://localhost:${PORT}`);
});

/**
 * Docker (and Ctrl-C) sends SIGTERM, then kills the process after the stop grace period.
 * Without this, a container that's asked to stop drops every in-flight download on the floor;
 * with it, the server refuses new connections and lets the current ones finish.
 */
function shutdown(signal) {
  console.log(`${signal} received — closing server`);
  // If a stuck client keeps a connection open, don't outlive the stop grace period.
  const force = setTimeout(() => {
    console.log("Forcing exit with connections still open");
    process.exit(0);
  }, 10_000);
  force.unref();

  server.close((error) => {
    if (error) console.error("Error while closing:", error.message);
    process.exit(0);
  });
  server.closeIdleConnections();
}

for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => shutdown(signal));

process.on("unhandledRejection", (reason) => {
  // A rejected promise nobody is awaiting would otherwise kill the process mid-download.
  // Log it loudly — it's a bug — but keep serving.
  console.error("Unhandled rejection:", reason?.stack || reason);
});
