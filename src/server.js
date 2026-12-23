// @ts-check
// The Badge server: the socket, the gates in front of every request, the route wiring, and shutdown.
//
// Not the entry point — the root `server.js` launcher imports this file, and it has to, because the
// config validation this file triggers at import time is exactly what the launcher is there to catch.
// Run `node server.js` (Node 26+, no deps), then open http://localhost:21475.
//
// The routing table lives in src/router.js. This file only owns the socket-level concerns — the bind
// address, timeouts, headers, shutdown — so the routing table stays readable.

import http from "node:http";
import { createRoutes } from "./router.js";
import { handleAdd, handleAddStatus, handleAddCancel } from "./routes/add.js";
import { handleDownload, handleDownloadStatus, handleDownloadCancel } from "./routes/download.js";
import { handleDraft, handleDraftStatus } from "./routes/draft.js";
import { handleFilenameSettings, handleFilenameSettingsStatus } from "./routes/filename-settings.js";
import { handleQueue } from "./routes/queue.js";
import { handleHealth, HEALTH_PATH } from "./routes/health.js";
import { serveStatic } from "./http/static.js";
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
// How long shutdown will wait for running jobs to unwind before exiting anyway. Under Docker this
// has to sit inside `stop_grace_period` (15s in docker/compose.yml) with room left for the close,
// or the container gets SIGKILLed mid-cleanup and the log ends without a word.
const FORCE_EXIT_MS = 12_000;

// How often the rate limiter is allowed to say so. See the refusal branch in the request handler.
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
// Normalised with the same helper that parses the request's Host, so an allow-list entry written
// `[::1]` matches a request that arrived as `[::1]:21475` — and one written `::1` matches it too.
const ALLOWED_HOST_SET = new Set(ALLOWED_HOSTS.split(",").map(hostWithoutPort).filter(Boolean));

/** @param {string | undefined} host */
function hostIsAllowed(host) {
  if (!host) return false;
  if (ALLOWED_HOST_SET.has(host)) return true;
  // A request that reached us by address, or by the loopback name, is one the user aimed at
  // this machine deliberately.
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

// The job endpoints, which a page asks two different questions of.
//
// A `GET` with no `?job=` is asked once per page load: "is anything running?" (see `resumeRunningJobs`
// in public/js/main.js). `404` is that question's documented answer when nothing is, so it's not a
// warning. A `GET` that *does* name a job is the poll: every open tab repeats it on a timer for as
// long as that job runs, so a ten-minute batch would write several hundred identical lines per tab —
// debug either way. A `404` naming a job still means that job was finished and forgotten, which is
// why the level is chosen from the status too rather than from the path alone.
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
    // No request timeout on purpose: a long clip response is the normal case, and the streaming
    // handlers police their own stalls.
  },
  async (request, response) => {
    // Applied before any handler can write, so even a 404 carries them. Defence in depth rather
    // than the main line: the app builds its DOM with textContent and never evals, so there's no
    // injection point to close today — but a fixed CSP means a future mistake gets caught in the
    // console instead of in production, and they cost nothing. serveStatic() overrides
    // `content-security-policy` for the page alone, because index.html holds inline tags (the
    // import map and the done-fold boot script) whose policy has to name a per-response nonce.
    for (const [name, value] of Object.entries(STRICT_SECURITY_HEADERS)) response.setHeader(name, value);

    // The liveness probe gets past both gates below, and `GET /healthz` is the only request that
    // does. See src/routes/health.js for why that's safe: the handler answers one fixed sentence, so
    // a caller who got here without passing the gates still learns nothing and can't make anything
    // happen. What it buys is a probe that works whoever runs it — a container runtime or an external
    // monitor sends whatever Host it likes, and a healthcheck that fails because `ALLOWED_HOSTS`
    // names a hostname the monitor never heard of just restarts a healthy container forever.
    const probe = isHealthProbe(request);

    // The probe is exempt from the limiter too, and for the same reason it's exempt from the gates: a
    // healthcheck that gets a 429 restarts a container that is working perfectly. It's also the one
    // endpoint a monitor calls on a schedule, so throttling it would punish the operator, not the
    // runaway. Everything else — including a refused Host — is counted.
    if (!probe) {
      const limit = rateLimiter.check(clientKey(request));
      if (!limit.allowed) {
        // `Retry-After` in seconds is the header browsers and clients actually read; the millisecond
        // figure is in the body so the page can back off precisely rather than by a whole second.
        response.setHeader("retry-after", Math.ceil(limit.retryAfterMs / 1000));
        response.setHeader("x-ratelimit-remaining", String(limit.remaining));
        // Refusals are not themselves rate-limited, so an unconditional warn here lets the one client
        // the limiter is supposed to contain write a line to stderr per request forever — the limiter
        // holds the traffic back while the log grows without bound. One line per second, with the
        // suppressed count attached, keeps the symptom visible without handing a runaway the log.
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
      // Worth a line even though it's a rejection: when a reverse proxy is misconfigured this is
      // the only trace there is, and the browser just shows a blank error. The configured list is
      // included so the fix is obvious without opening a shell in the container.
      httpLog.warn("refused", { host: host || "(none)", reason: "not in ALLOWED_HOSTS", allowed: ALLOWED_HOSTS });
      sendError(response, 400, "bad host");
      return;
    }

    // The Host check above says *which server* the client thinks it reached; it says nothing about
    // *which website* the request came from, so it can't stop a page on another site from POSTing
    // to http://localhost:21475 with a perfectly legitimate Host. This gate does.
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

    let url;
    try {
      // The host is only used to resolve a relative path; the request line is always absolute.
      url = new URL(request.url ?? "", "http://localhost");
    } catch {
      // Redacted like every other logged url: `request.url` is the request target verbatim, and Node's
      // parser accepts absolute-form targets that the `URL` constructor rejects, so this line can be
      // reached with an arbitrary query string attached.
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
    httpLog.at(level, `${request.method} ${url.pathname} ${status}`, {
      ms: Number(process.hrtime.bigint() - started) / 1e6 | 0,
      bytes: Number(response.getHeader("content-length") ?? 0) || undefined,
    });
  });
}

// A socket that has stopped mid-request (a browser tab closed during a download) is the
// common case, not an error, so it's ignored rather than logged.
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
  log.info("starting", {
    node: process.version,
    pid: process.pid,
    // The ids the process really has. Under Docker these come from the image's `node` user, which
    // the PUID/PGID build args renumber — so if they aren't what you built for, the bind mount will
    // be owned by someone else and clip writes will fail.
    uid: process.getuid?.() ?? "n/a",
    gid: process.getgid?.() ?? "n/a",
  });
  log.info("config", {
    host: HOST,
    port: PORT,
    tz: TIMEZONE,
    allowed_hosts: ALLOWED_HOSTS,
    user_agent: USER_AGENT === DEFAULT_USER_AGENT ? "default" : "custom",
    output_dir: OUTPUT_DIR,
    debug_dir: DEBUG_DIR,
    log_level: logLevel(),
  });
  log.debug("tunings", {
    fetch_timeout_ms: FETCH_TIMEOUT_MS,
    cdn_connections: CDN_CONNECTIONS,
    lookahead: LOOKAHEAD_PARTS,
    buffer_bytes: MAX_BUFFERED_BYTES,
    save_concurrency: SAVE_CONCURRENCY_CLIPS,
    // Reported as `off` rather than `0` because a reader skimming the log should not have to work out
    // whether zero means "no requests allowed" — which would be a server that answers nothing.
    rate_limit: rateLimiter.enabled ? `${RATE_LIMIT_PER_SECOND}/s (burst ${RATE_LIMIT_BURST})` : "off",
  });

  // A typo'd level silently behaves as `info`, which is exactly the kind of thing that makes
  // "I set debug and saw nothing" hard to spot from inside a container.
  if (invalidLogLevel) log.warn("unrecognised LOG_LEVEL, using info", { value: invalidLogLevel });

  // The clip and state folders, checked before the first save needs them. Under Docker a bind mount
  // that nobody created is made by the daemon as root while this process runs as uid 1000, so the
  // symptom is a healthy-looking container whose first save fails with EACCES minutes later — much
  // slower to trace back than one line here. See src/preflight.js.
  for (const warning of preflightWarnings()) log.warn(`the ${warning}`, { help: "docs/deployment.md" });

  // The address the log names is the address that was bound, so a loopback-only server can't be
  // mistaken for one the LAN can reach — and vice versa, which is the case that matters.
  // `address()` is a string for a unix socket or a named pipe; this server only ever listens on a
  // port, so the object form is the only one that can arrive — but the type says otherwise.
  const bound = /** @type {import("node:net").AddressInfo | null} */ (server.address());
  const allInterfaces = bound?.address === "0.0.0.0" || bound?.address === "::";
  log.info("listening", {
    url: `http://${allInterfaces ? "localhost" : bound?.address}:${PORT}`,
    bind: bound?.address,
    // Worth saying out loud: the app has no login, so anything that can reach this address can use it.
    ...(allInterfaces
      ? { warning: "listening on every interface — anyone who can reach this machine can use Badge" }
      : {}),
  });
}

// Bound to HOST, not to everything. See src/config.js: the default is loopback because there's no
// login, and the Docker image is what opts out (its own network namespace is the boundary).
//
// Everything that can go wrong with the process is wired up *before* `listen` runs, because `listen`
// reports failures on a later tick and a crash can arrive as soon as the socket is being opened. A
// `uncaughtException` that lands before its handler exists is printed by Node itself — a raw,
// undated stack dump, which is the one thing this file's handler exists to avoid.
server.on("error", (/** @type {NodeJS.ErrnoException} */ error) => {
  // `listen` reports failures asynchronously, so without this a hostname that doesn't resolve or an
  // address this machine doesn't have leaves the process sitting there with no server and no explanation.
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
  // Same net effect as Node's default — the process dies — but the crash lands as one timestamped
  // line rather than a multi-line dump interleaved into the access log, which is what makes a
  // restart under `restart: unless-stopped` traceable to the code that caused it.
  log.error("uncaught exception, exiting", { error: error?.stack || error });
  process.exit(1);
});

process.on("unhandledRejection", (/** @type {{ stack?: string } | undefined} */ reason) => {
  // A rejected promise nobody is awaiting would otherwise kill the process mid-download.
  // Log it loudly — it's a bug — but keep serving.
  log.error("unhandled rejection", { error: reason?.stack || reason });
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
 * So the jobs are cancelled first and awaited, which is what lets `runTask`'s cleanup run.
 *
 * Cancelling rather than finishing is deliberate: a clip mid-write can't be completed inside the stop
 * grace period anyway, and a half-written file renamed into place is worse than one never started.
 */
/** @param {string} signal */
async function shutdown(signal) {
  log.info("shutdown", { signal });
  if (shuttingDown) return;
  shuttingDown = true;

  // If a stuck client or a scrape that ignores the cancel keeps us waiting, don't outlive the stop
  // grace period — report what we gave up on rather than being SIGKILLed silently mid-cleanup.
  const deadline = setTimeout(() => {
    log.warn("shutdown deadline reached, exiting with work still unwound");
    process.exit(0);
  }, FORCE_EXIT_MS);
  deadline.unref();

  // Stop new jobs and unwind the running ones before closing the sockets, so a viewer attached to
  // a cancelled batch sees its terminal line instead of a stream that simply stops. Which jobs
  // there are is the job layer's business, not this file's (see src/jobs/shutdown.js).
  await shutdownAllJobs();

  // Nothing to flush: the queue, the done list and the links-box draft are memory only, so a restart
  // is expected to find them empty. The clips a batch already wrote are files on disk and are not
  // this server's to tidy.

  server.close((error) => {
    if (error) log.error("error while closing", { error });
    process.exit(0);
  });
  server.closeIdleConnections();
}
