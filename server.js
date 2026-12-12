// Badge server. Run `node server.js` (Node 26+, no deps), then open http://localhost:21475.
//
// Routes live in src/router.js: POST /profile, /lookup, /sizes, /resolve and /download; the GET and
// DELETE halves of each of those; the GET, POST and DELETE halves of /collection; the GET and PUT
// halves of /draft; and GET /* for the static files.
// This file only owns the socket-level concerns — the bind address, timeouts, headers, shutdown — so
// the routing table stays readable.

import http from "node:http";
import { createRoutes } from "./src/router.js";
import { handleProfile, handleProfileStatus, handleProfileCancel } from "./src/routes/profile.js";
import { handleLookup, handleLookupStatus, handleLookupCancel } from "./src/routes/lookup.js";
import { handleSizes, handleSizesStatus, handleSizesCancel } from "./src/routes/sizes.js";
import { handleResolve } from "./src/routes/resolve.js";
import { handleDownload, handleDownloadStatus, handleDownloadCancel } from "./src/routes/download.js";
import { handleLinks, handleLinksStatus, handleLinksCancel } from "./src/routes/links.js";
import { handleDraft, handleDraftStatus } from "./src/routes/draft.js";
import { handleFilenameSettings, handleFilenameSettingsStatus } from "./src/routes/filename-settings.js";
import { handleCollection } from "./src/routes/collection.js";
import { serveStatic } from "./src/http/static.js";
import { contentSecurityPolicy, SECURITY_HEADERS_BASE } from "./src/http/security-headers.js";
import { checkAccess } from "./src/http/access.js";
import { isIpLiteral, sendError } from "./src/http/helpers.js";
import { shutdownJobs as shutdownDownloadJobs } from "./src/jobs/download-jobs.js";
import { shutdownJobs as shutdownProfileJobs } from "./src/jobs/profile-jobs.js";
import { shutdownJobs as shutdownLinkJobs } from "./src/jobs/link-jobs.js";
import { shutdownJobs as shutdownLookupJobs } from "./src/jobs/lookup-jobs.js";
import { shutdownJobs as shutdownSizeJobs } from "./src/jobs/size-jobs.js";
import { createLogger, invalidLogLevel, logLevel } from "./src/log.js";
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
  SAVE_CONCURRENCY_CLIPS,
  TIMEZONE,
  USER_AGENT,
} from "./src/config.js";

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
const ALLOWED_HOST_SET = new Set(
  ALLOWED_HOSTS.split(",")
    .map((host) => host.trim().toLowerCase())
    .filter(Boolean),
);

/** The host a request arrived for, with any port stripped, or "" when there wasn't one. */
function requestHost(header) {
  if (!header) return "";
  // "host:port" is the normal shape; strip it before matching the allow-list.
  return header.toLowerCase().replace(/:\d+$/, "");
}

function hostIsAllowed(host) {
  if (!host) return false;
  if (ALLOWED_HOST_SET.has(host)) return true;
  // A request that reached us by address, or by the loopback name, is one the user aimed at
  // this machine deliberately.
  return host === "localhost" || isIpLiteral(host);
}

/**
 * Headers that never vary, plus the strict CSP. Defence in depth rather than the main line: the
 * app builds its DOM with textContent and never evals, so there's no injection point to close
 * today — but a fixed CSP means a future mistake gets caught in the console instead of in
 * production, and they cost nothing.
 *
 * serveStatic() overrides `content-security-policy` for the page alone, because index.html holds
 * three inline tags (the import map and two boot scripts) whose policy has to name a per-response
 * nonce.
 */
const CSP_STRICT = contentSecurityPolicy(null);
const SECURITY_HEADERS = { "content-security-policy": CSP_STRICT, ...SECURITY_HEADERS_BASE };

const routes = createRoutes({
  handleProfile,
  handleProfileStatus,
  handleProfileCancel,
  handleLookup,
  handleLookupStatus,
  handleLookupCancel,
  handleSizes,
  handleSizesStatus,
  handleSizesCancel,
  handleResolve,
  handleDownload,
  handleDownloadStatus,
  handleDownloadCancel,
  handleLinks,
  handleLinksStatus,
  handleLinksCancel,
  handleDraft,
  handleDraftStatus,
  handleFilenameSettings,
  handleFilenameSettingsStatus,
  handleCollection,
  serveStatic,
});

// The API paths, so the access log can log a request at info but a page's file lookups at debug.
const API_PATHS = routes.apiPaths();

// The job endpoints, which a page asks two different questions of.
//
// A `GET` with no `?job=` is asked once per page load: "is anything running?" (see `resumeRunningJobs`
// in public/js/main.js). `404` is that question's documented answer when nothing is, so it's not a
// warning — and logging it as one made every ordinary refresh print two lines of nothing-wrong.
//
// A `GET` that *does* name a job is the poll: every open tab repeats it on a timer for as long as
// that job runs, so a ten-minute batch would write several hundred identical lines per tab. It's
// debug either way. A `404` naming a job still means that job was finished and forgotten, which is
// why the level is chosen from the status too rather than from the path alone.
const JOB_STATUS_PATHS = new Set(["/download", "/profile", "/links", "/lookup", "/sizes"]);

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

    const host = requestHost(request.headers.host);
    if (!hostIsAllowed(host)) {
      // Worth a line even though it's a rejection: when a reverse proxy is misconfigured this is
      // the only trace there is, and the browser just shows a blank error. The configured list is
      // included so the fix is obvious without opening a shell in the container.
      httpLog.warn("refused", { host: host || "(none)", reason: "not in ALLOWED_HOSTS", allowed: ALLOWED_HOSTS });
      response.writeHead(400, { "content-type": "text/plain; charset=utf-8" });
      response.end("bad host");
      return;
    }

    // The Host check above says *which server* the client thinks it reached; it says nothing about
    // *which website* the request came from, so it can't stop a page on another site from POSTing
    // to http://localhost:21475 with a perfectly legitimate Host. This gate does.
    const access = checkAccess(request);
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
      url = new URL(request.url, "http://localhost");
    } catch {
      httpLog.warn("rejected", { reason: "unparseable request line", url: request.url });
      response.writeHead(400, { "content-type": "text/plain; charset=utf-8" });
      response.end("bad request");
      return;
    }

    logAccess(request, response, url);
    await routes.dispatch(request, response, url);
  },
);

/**
 * Emits one line per request when it finishes.
 *
 * Static file serving is held to `debug` — a page load is a dozen requests, and at `info` the
 * interesting lines (a batch, a failure, a refused host) would drown. API calls and anything that
 * didn't end 2xx are logged at `info`, which is what makes `docker logs -f` show a save
 * progressing.
 *
 * The query string never reaches the line: Medal's CDN links carry a signed `?auth=` that works
 * as a standalone download link, and logs get pasted into issues.
 */
function logAccess(request, response, url) {
  const isStatic = !API_PATHS.has(url.pathname);
  const isJobPoll = request.method === "GET" && JOB_STATUS_PATHS.has(url.pathname);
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
          : isStatic || isJobPoll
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
server.on("clientError", (error, socket) => {
  if (socket.writable) socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
});

/**
 * Reports the configuration the process actually resolved, which is the single most useful thing
 * a container can print.
 *
 * Under Docker you can't see the environment without a shell, and the app directory is mounted
 * read-only, so when clip writes fail or every request comes back `bad host` the alternative is
 * guessing. These lines are the effective values after defaults and validation, not the raw
 * environment — so a `TZ` that fell back is visible rather than implied. The user agent is reported
 * as `default` or `custom` rather than spelled out: it's long, and the value is already in `.env`.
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
  });

  // A typo'd level silently behaves as `info`, which is exactly the kind of thing that makes
  // "I set debug and saw nothing" hard to spot from inside a container.
  if (invalidLogLevel) log.warn("unrecognised LOG_LEVEL, using info", { value: invalidLogLevel });

  // The address the log names is the address that was bound, so a loopback-only server can't be
  // mistaken for one the LAN can reach — and vice versa, which is the case that matters.
  const bound = server.address();
  log.info("listening", {
    url: `http://${bound?.address === "0.0.0.0" || bound?.address === "::" ? "localhost" : bound?.address}:${PORT}`,
    bind: bound?.address,
    // Worth saying out loud: the app has no login, so anything that can reach this address can use it.
    ...(bound?.address === "0.0.0.0" || bound?.address === "::"
      ? { warning: "listening on every interface — anyone who can reach this machine can use Badge" }
      : {}),
  });
}

// Bound to HOST, not to everything. See src/config.js: the default is loopback because there's no
// login, and the Docker image is what opts out (its own network namespace is the boundary).
server.listen(PORT, HOST, logStartup);

// A hostname that doesn't resolve, or an address this machine doesn't have, fails here rather than at
// startup logging — `listen` reports it asynchronously, so without this the process just sits there
// with no server and no explanation.
server.on("error", (error) => {
  if (error.code === "EADDRINUSE") {
    log.error(`port ${PORT} is already in use — set PORT, or stop whatever is holding it`);
  } else if (error.code === "EACCES") {
    log.error(`can't bind ${HOST}:${PORT} — ports below 1024 need root, and this app doesn't`);
  } else {
    log.error(`can't listen on ${HOST}:${PORT} — ${error.message}`);
  }
  process.exit(1);
});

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
 * Cancelling rather than finishing is deliberate: a clip mid-write can't be completed inside the
 * stop grace period anyway, and a half-written file renamed into place is worse than one that was
 * never started. The clips already saved stay on disk, and the batch's own log lines say how far it
 * got.
 */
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
  // a cancelled batch sees its terminal line instead of a stream that simply stops.
  await Promise.all([
    shutdownDownloadJobs(),
    shutdownProfileJobs(),
    shutdownLinkJobs(),
    shutdownLookupJobs(),
    shutdownSizeJobs(),
  ]);

  // Nothing to flush: the queue, the done list and the links-box draft are memory only, so a restart
  // is expected to find them empty. The clips a batch already wrote are files on disk and are not
  // this server's to tidy.

  server.close((error) => {
    if (error) log.error("error while closing", { error });
    process.exit(0);
  });
  server.closeIdleConnections();
}

for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => shutdown(signal));

process.on("uncaughtException", (error) => {
  // Same net effect as Node's default — the process dies — but the crash lands in the log as one
  // timestamped line instead of a bare multi-line dump interleaved into the access log, which is
  // what makes a restart under `restart: unless-stopped` traceable to the code that caused it.
  log.error("uncaught exception, exiting", { error: error?.stack || error });
  process.exit(1);
});

process.on("unhandledRejection", (reason) => {
  // A rejected promise nobody is awaiting would otherwise kill the process mid-download.
  // Log it loudly — it's a bug — but keep serving.
  log.error("unhandled rejection", { error: reason?.stack || reason });
});
