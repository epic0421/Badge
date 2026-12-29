// @ts-check

import http from "node:http";
import { createRoutes } from "./router.js";
import { handleAdd, handleAddStatus, handleAddCancel } from "./routes/add.js";
import { handleDownload, handleDownloadStatus, handleDownloadCancel } from "./routes/download.js";
import { handleDraft, handleDraftStatus } from "./routes/draft.js";
import { handleFilenameSettings, handleFilenameSettingsStatus } from "./routes/filename-settings.js";
import { handleQueue } from "./routes/queue.js";
import { handleHealth, HEALTH_PATH } from "./routes/health.js";
import { hasParentTraversal, serveStatic } from "./http/static.js";
import { STRICT_SECURITY_HEADERS } from "./http/security-headers.js";
import { checkAccess } from "./http/access.js";
import { hostWithoutPort, isIpLiteral, sendError } from "./http/helpers.js";
import { createRateLimiter, clientKey } from "./http/rate-limit.js";
import { shutdownAllJobs } from "./jobs/shutdown.js";
import { preflightWarnings } from "./preflight.js";
import { createLogger, invalidLogLevel, logLevel, redactUrl } from "./log.js";
import {
  ALLOWED_HOSTS,
  CDN_CONNECTIONS,
  DEBUG_DIR,
  DEFAULT_USER_AGENT,
  FETCH_TIMEOUT_MS,
  HOST,
  LOOKAHEAD_PARTS,
  MAX_BUFFERED_BYTES,
  OUTPUT_DIR,
  PORT,
  RATE_LIMIT_BURST,
  RATE_LIMIT_PER_SECOND,
  SAVE_CONCURRENCY_CLIPS,
  TIMEZONE,
  USER_AGENT,
} from "./config.js";

const log = createLogger("badge");
const httpLog = createLogger("http");

/** Set by the first SIGTERM/SIGINT, so a second signal can't restart the shutdown sequence. */
let shuttingDown = false;

const HEADERS_TIMEOUT_MS = 15_000;
const REQUEST_TIMEOUT_MS = 120_000;
const KEEP_ALIVE_TIMEOUT_MS = 10_000;
const MAX_HEADER_BYTES = 32 * 1024;
const FORCE_EXIT_MS = 12_000;

const THROTTLE_LOG_INTERVAL_MS = 1_000;
let lastThrottleLogMs = 0;
let suppressedThrottles = 0;

/**
 * Requests must arrive with a Host we can account for. Without this, a page on any site the
 * user visits can point `fetch` at `http://localhost:21475/download` and drive the server — the
 * browser sends whatever Host the attacker's DNS resolves to, so the only defence is to reject
 * hosts we didn't expect.
 *
 * IP literals and "localhost" are always accepted: that's how a local server is reached, and
 * neither can be the rebinding trick. In a DNS-rebinding attack the browser is told to talk to
 * the attacker's own domain, so the Host header reads `evil.test:21475` even though the address
 * resolved to 127.0.0.1 — which is exactly what this check catches.
 *
 * It is not redundant with the cross-site gate below. That gate only refuses writes, so a rebound
 * page reaching this server could still attach to a job in flight with a bare `GET /download` and
 * watch what the user is saving. The Host check is what stops it getting that far.
 *
 * Set ALLOWED_HOSTS to add the names you actually use, once the server is reachable from
 * a network.
 */
const ALLOWED_HOST_SET = new Set(ALLOWED_HOSTS.split(",").map(hostWithoutPort).filter(Boolean));

/** @param {string | undefined} host */
function hostIsAllowed(host) {
  if (!host) return false;
  if (ALLOWED_HOST_SET.has(host)) return true;
  return host === "localhost" || isIpLiteral(host);
}

const routes = createRoutes({
  handleAdd,
  handleAddStatus,
  handleAddCancel,
  handleDownload,
  handleDownloadStatus,
  handleDownloadCancel,
  handleDraft,
  handleDraftStatus,
  handleFilenameSettings,
  handleFilenameSettingsStatus,
  handleQueue,
  handleHealth,
  serveStatic,
});

const API_PATHS = routes.apiPaths();

/**
 * True when this request is asking for the liveness probe.
 *
 * Checked off the raw request line rather than a parsed URL, because it has to answer *before* the
 * Host gate — and the Host gate is what a probe from a container runtime trips. `request.url` is the
 * request line verbatim, so the query string has to come off; a trailing slash is not accepted, since
 * a probe that asks for `/healthz/` is a misconfigured probe. It is then treated like any other path:
 * refused `400` if its Host is not allowed, otherwise a `404` from the router, which has no such route.
 *
 * The method is part of the test so the exemption covers exactly the one route that was registered,
 * which means `HEAD` is not exempt either: a monitor probing with `HEAD /healthz` gets `400` from
 * the Host gate when its Host is refused, and `405` from the router when it's allowed, because only
 * `GET` is registered for the probe.
 *
 * A `POST /healthz` is likewise not exempt, so it meets every gate in turn: `400` from the Host gate,
 * `403` from the cross-site gate for a foreign Origin, `415` from that same gate for a body that
 * isn't JSON, and only past all of them `405` from the router. So the bypass can never be widened
 * into a way of reaching a write handler without a same-origin page.
 */
/** @param {import("node:http").IncomingMessage} request */
function isHealthProbe(request) {
  if (request.method !== "GET") return false;
  const path = String(request.url).split("?", 1)[0];
  return path === HEALTH_PATH;
}

const JOB_STATUS_PATHS = new Set(["/add", "/download"]);

/**
 * The per-client request ceiling. See src/http/rate-limit.js for why a token bucket, and
 * src/config.js for the two numbers and how to turn the whole thing off.
 */
const rateLimiter = createRateLimiter({
  capacity: RATE_LIMIT_BURST,
  refillPerSecond: RATE_LIMIT_PER_SECOND,
  disabled: RATE_LIMIT_PER_SECOND === 0,
});

const server = http.createServer(
  {
    headersTimeout: HEADERS_TIMEOUT_MS,
    requestTimeout: REQUEST_TIMEOUT_MS,
    keepAliveTimeout: KEEP_ALIVE_TIMEOUT_MS,
    maxHeaderSize: MAX_HEADER_BYTES,
  },
  async (request, response) => {
    for (const [name, value] of Object.entries(STRICT_SECURITY_HEADERS)) response.setHeader(name, value);

    const probe = isHealthProbe(request);

    if (!probe) {
      const limit = rateLimiter.check(clientKey(request));
      if (!limit.allowed) {
        response.setHeader("retry-after", Math.ceil(limit.retryAfterMs / 1000));
        response.setHeader("x-ratelimit-remaining", String(limit.remaining));
        const now = Date.now();
        suppressedThrottles += 1;
        if (now - lastThrottleLogMs >= THROTTLE_LOG_INTERVAL_MS) {
          httpLog.warn("throttled", {
            method: request.method,
            path: String(request.url).split("?", 1)[0],
            retry_after_ms: limit.retryAfterMs,
            suppressed: suppressedThrottles - 1,
          });
          suppressedThrottles = 0;
          lastThrottleLogMs = now;
        }
        sendError(response, 429, `Too many requests. Try again in ${Math.ceil(limit.retryAfterMs / 1000)} seconds.`);
        return;
      }
    }

    const host = hostWithoutPort(request.headers.host);
    if (!probe && !hostIsAllowed(host)) {
      httpLog.warn("refused", { host: host || "(none)", reason: "not in ALLOWED_HOSTS", allowed: ALLOWED_HOSTS });
      sendError(response, 400, "bad host");
      return;
    }

    /** @type {import("./http/access.js").AccessVerdict} */
    const access = probe ? { ok: true } : checkAccess(request);
    if (!access.ok) {
      httpLog.warn("refused", {
        method: request.method,
        origin: request.headers.origin || undefined,
        reason: access.reason,
      });
      sendError(response, access.status, access.message);
      return;
    }

    // URL parsing normalizes literal dot segments before the static handler sees them. Check the
    // raw path first so `/../index.html` cannot become an alias for a file inside public/.
    const rawPath = String(request.url ?? "").split("?", 1)[0];
    if (!probe && hasParentTraversal(rawPath)) {
      httpLog.warn("refused", { reason: "parent path segment" });
      sendError(response, 404, "not found");
      return;
    }

    let url;
    try {
      url = new URL(request.url ?? "", "http://localhost");
    } catch {
      httpLog.warn("rejected", { reason: "unparseable request line", url: redactUrl(request.url ?? "") });
      sendError(response, 400, "bad request");
      return;
    }

    logAccess(request, response, url);
    await routes.dispatch(request, response, url);
  },
);

/**
 * Emits one line per request when it finishes.
 *
 * Static file serving is held to `debug` — a page load is roughly 40 requests, and at `info` the
 * interesting lines (a batch, a failure, a refused host) would drown. API calls and anything that
 * didn't end 2xx are logged at `info`, which is what makes `docker logs -f` show a save progressing.
 *
 * The liveness probe is held to `debug` for the same reason as a file lookup, only more so: it arrives
 * every 30 seconds for as long as the container runs, so at `info` it would be the only thing anyone
 * ever saw. A probe that *fails* still surfaces, because the status rule below outranks this one.
 *
 * The query string never reaches the line: Medal's CDN links carry a signed `?auth=` that works as a
 * standalone download link, and logs get pasted into issues.
 */
/**
 * @param {import("node:http").IncomingMessage} request
 * @param {import("node:http").ServerResponse} response
 * @param {URL} url
 */
function logAccess(request, response, url) {
  const isStatic = !API_PATHS.has(url.pathname);
  const isJobPoll = request.method === "GET" && JOB_STATUS_PATHS.has(url.pathname);
  const isProbe = isHealthProbe(request);
  const started = process.hrtime.bigint();

  response.once("finish", () => {
    const status = response.statusCode;
    const level =
      status >= 500
        ? "error"
        : status >= 400
          ? isJobPoll && status === 404 && !url.searchParams.has("job")
            ? "debug"
            : "warn"
          : isStatic || isJobPoll || isProbe
            ? "debug"
            : "info";
    httpLog.at(level, `${request.method} ${url.pathname} returned ${status}`, {
      ms: Number(process.hrtime.bigint() - started) / 1e6 | 0,
      bytes: Number(response.getHeader("content-length") ?? 0) || undefined,
    });
  });
}

server.on("clientError", (/** @type {Error} */ _error, /** @type {import("node:stream").Duplex} */ socket) => {
  if (socket.writable) socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
});

/**
 * Reports the configuration the process actually resolved, which is the single most useful thing a
 * container can print: under Docker you can't see the environment without a shell, so when clip
 * writes fail or every request comes back `bad host` the alternative is guessing.
 *
 * These are the effective values after defaults and validation, not the raw environment — so a `TZ`
 * that fell back is visible rather than implied. The user agent is reported as `default` or `custom`
 * rather than spelled out: it's long, and the value is already in `.env`.
 */
function logStartup() {
  log.info("Starting server", {
    node: process.version,
    pid: process.pid,
    uid: process.getuid?.() ?? "n/a",
    gid: process.getgid?.() ?? "n/a",
  });
  log.info("Server configuration", {
    host: HOST,
    port: PORT,
    tz: TIMEZONE,
    allowed_hosts: ALLOWED_HOSTS,
    user_agent: USER_AGENT === DEFAULT_USER_AGENT ? "default" : "custom",
    output_dir: OUTPUT_DIR,
    debug_dir: DEBUG_DIR,
    log_level: logLevel(),
  });
  log.debug("Server tuning", {
    fetch_timeout_ms: FETCH_TIMEOUT_MS,
    cdn_connections: CDN_CONNECTIONS,
    lookahead: LOOKAHEAD_PARTS,
    buffer_bytes: MAX_BUFFERED_BYTES,
    save_concurrency: SAVE_CONCURRENCY_CLIPS,
    rate_limit: rateLimiter.enabled ? `${RATE_LIMIT_PER_SECOND}/s (burst ${RATE_LIMIT_BURST})` : "off",
  });

  if (invalidLogLevel) log.warn("Unrecognised LOG_LEVEL; using info", { value: invalidLogLevel });

  for (const warning of preflightWarnings()) log.warn(`Configuration warning: ${warning}`, { help: "docs/deployment.md" });

  const bound = /** @type {import("node:net").AddressInfo | null} */ (server.address());
  const allInterfaces = bound?.address === "0.0.0.0" || bound?.address === "::";
  log.info("Server listening", {
    url: `http://${allInterfaces ? "localhost" : bound?.address}:${PORT}`,
    bind: bound?.address,
    ...(allInterfaces
      ? { warning: "listening on every interface — anyone who can reach this machine can use Badge" }
      : {}),
  });
}

server.on("error", (/** @type {NodeJS.ErrnoException} */ error) => {
  if (error.code === "EADDRINUSE") {
    log.error(`port ${PORT} is already in use — set PORT, or stop whatever is holding it`);
  } else if (error.code === "EACCES") {
    log.error(`can't bind ${HOST}:${PORT} — ports below 1024 need root, and this app doesn't`);
  } else {
    log.error(`can't listen on ${HOST}:${PORT} — ${error.message}`);
  }
  process.exit(1);
});

process.on("uncaughtException", (error) => {
  log.error("Uncaught exception; exiting", { error: error?.stack || error });
  process.exit(1);
});

process.on("unhandledRejection", (/** @type {{ stack?: string } | undefined} */ reason) => {
  log.error("Unhandled rejection", { error: reason?.stack || reason });
});

for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => shutdown(signal));

server.listen(PORT, HOST, logStartup);

/**
 * Docker (and Ctrl-C) sends SIGTERM, then kills the process after the stop grace period.
 * Without this, a container that's asked to stop drops every in-flight download on the floor;
 * with it, the server refuses new connections and lets the current ones finish.
 *
 * Closing the HTTP server is only half the job. A save or a scrape runs on the server's clock, not
 * the request's, so it keeps going after every viewer has gone — and if the process dies between a
 * clip's last byte and its rename, the user loses that clip *and* inherits a hidden `.part` file.
 * So the HTTP server is closed first to refuse new connections, then the jobs are cancelled and
 * awaited, which is what lets `runTask`'s cleanup run.
 *
 * Cancelling rather than finishing is deliberate: a clip mid-write can't be completed inside the stop
 * grace period anyway, and a half-written file renamed into place is worse than one never started.
 */
/** @param {string} signal */
async function shutdown(signal) {
  log.info("Shutdown requested", { signal });
  if (shuttingDown) return;
  shuttingDown = true;

  const deadline = setTimeout(() => {
    log.warn("shutdown deadline reached, exiting with work still unwound");
    process.exit(0);
  }, FORCE_EXIT_MS);
  deadline.unref();

  const closed = new Promise((/** @type {(value: void) => void} */ resolve) => {
    server.close((error) => {
      if (error) log.error("Error while closing the HTTP server", { error });
      resolve();
    });
    server.closeIdleConnections();
  });

  try {
    await shutdownAllJobs();
  } catch (error) {
    log.error("Error while stopping jobs", { error });
  }
  await closed;
  process.exit(0);
}
