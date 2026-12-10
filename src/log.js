// One logging path for the whole server, shaped for `docker logs`.
//
// Before this, the app logged through bare `console` calls, which had three problems under
// Docker: no timestamps of the app's own (Docker stamps them, but `node server.js` had none),
// no levels (so a genuine failure sat next to a startup banner and neither could be turned
// down), and no record of what the process had actually been *configured* with — which is the
// first thing you want when a container misbehaves and you can't see its environment.
//
// Records are single lines of fixed-shape text rather than JSON. `docker logs` is read by a
// person in a terminal far more often than it is parsed, and `key=value` tails and greps
// cleanly either way:
//
//   2026-12-10T00:22:01.318-08:00  info   badge   listening  port=21475  tz=America/Los_Angeles
//   2026-12-10T00:22:04.001-08:00  warn   http    refused    host=evil.test  reason=not in ALLOWED_HOSTS
//
// Levels, quietest first: `quiet` < `error` < `warn` < `info` < `debug`. `info` is the default
// and what a container should run at: startup, jobs, and every API request. `debug` adds static
// file serving and per-clip detail, which is a lot of lines for a large batch.
//
// Everything is one line per record, including stacks — a multi-line record breaks `docker logs
// | grep`, so newlines inside a value are escaped rather than emitted.

const LEVELS = ["quiet", "error", "warn", "info", "debug"];
const RANK = new Map(LEVELS.map((name, index) => [name, index]));
const DEFAULT_LEVEL = "info";

/**
 * Resolves `LOG_LEVEL`, falling back to the default when it's unset or unrecognised.
 *
 * Under the Node test runner (`NODE_TEST_CONTEXT` is set by the runner itself) the default
 * becomes `quiet`. The request and job logging fires on plenty of error paths that tests
 * exercise deliberately, and a wall of expected warnings makes real test output unreadable.
 * Setting `LOG_LEVEL` explicitly still wins, so a case can opt in.
 */
function resolveLevel(raw) {
  const value = String(raw ?? "").trim().toLowerCase();
  if (RANK.has(value)) return value;
  if (String(raw ?? "").trim() !== "") return DEFAULT_LEVEL;
  return process.env.NODE_TEST_CONTEXT ? "quiet" : DEFAULT_LEVEL;
}

let current = resolveLevel(process.env.LOG_LEVEL);

/** The raw `LOG_LEVEL` when it was set but isn't a level this file knows about, else null. */
export const invalidLogLevel = (() => {
  const raw = String(process.env.LOG_LEVEL ?? "").trim();
  return raw !== "" && !RANK.has(raw.toLowerCase()) ? raw : null;
})();

export function logLevel() {
  return current;
}

/**
 * Changes the level for the whole process. Returns false if the name isn't a level. Useful for
 * tests, and for raising a live server to `debug` from a REPL without restarting it.
 */
export function setLevel(name) {
  const value = String(name ?? "").trim().toLowerCase();
  if (!RANK.has(value)) return false;
  current = value;
  return true;
}

export function isEnabled(level) {
  return (RANK.get(level) ?? 0) <= RANK.get(current);
}

/**
 * A timestamp in the machine's local wall clock, with its UTC offset: `2026-12-10T00:22:01.318-08:00`.
 *
 * `toISOString()` is always UTC, so under a container whose `TZ` is set (which `config.js` does
 * from `TIMEZONE`) the app's own clock read eight hours off Docker's stamp and the operator's
 * watch. Local fields plus the real offset keep it matching both while staying unambiguous — the
 * offset is what makes `00:22:01-08:00` and `08:22:01Z` the same instant, not a coincidence.
 */
function localTimestamp(date = new Date()) {
  const pad = (n, width = 2) => String(n).padStart(width, "0");
  // getTimezoneOffset() is minutes *behind* UTC (Los Angeles in winter: +480), so flip the sign.
  const offsetMinutes = -date.getTimezoneOffset();
  const sign = offsetMinutes < 0 ? "-" : "+";
  const abs = Math.abs(offsetMinutes);
  const offset = `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
  const ymd = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  const hms = `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
  return `${ymd}T${hms}.${pad(date.getMilliseconds(), 3)}${offset}`;
}

function oneLine(text) {
  return String(text).replace(/\s*\n\s*/g, " ");
}

/** Quotes only when the text would otherwise be ambiguous inside a space-separated line. */
function quote(text) {
  const value = String(text);
  if (value !== "" && !/[\s"=]/.test(value)) return value;
  return JSON.stringify(value);
}

/**
 * A value for a `key=value` pair.
 *
 * Bare where it's safe (numbers, and words with no spaces), JSON-quoted otherwise, so
 * `port=21475` stays clean while `file="My clip.mp4"` can still be split on spaces. An Error is
 * flattened to its message — and to a one-line stack as well, but only at `debug`, where the
 * extra width is what the level is asking for.
 */
function formatField(key, value) {
  if (value instanceof Error) {
    const message = `${key}=${quote(value.message || value.name)}`;
    if (!isEnabled("debug") || !value.stack) return message;
    return `${message} ${key}_stack=${quote(oneLine(value.stack))}`;
  }
  if (typeof value === "number" || typeof value === "boolean") return `${key}=${value}`;
  // oneLine first: a caller that hands us `error.stack` as a string would otherwise emit a
  // multi-line record, which is the one thing this file's format exists to prevent.
  if (typeof value === "string") return `${key}=${quote(oneLine(value))}`;
  return `${key}=${quote(oneLine(JSON.stringify(value)))}`;
}

/**
 * Strips the query from a URL before it reaches a log line.
 *
 * Medal's CDN links carry a signature (`?auth=exp=…~hmac=…`) that authorises the download on its
 * own, so a log full of them is a log full of working links to other people's clips — and logs
 * get pasted into issues. The path still identifies the clip, which is all a log line needs.
 */
export function redactUrl(raw) {
  if (typeof raw !== "string" || raw === "") return String(raw ?? "");
  const cut = raw.search(/[?#]/);
  if (cut === -1) return raw;
  // Only what's between "?" and "#" is a query. A fragment is never sent to a server, so it isn't
  // part of what we fetched and carries nothing a log line needs — dropping it also stops a bare
  // `…#top` from reading as one param called "top".
  const hash = raw.indexOf("#", cut);
  const query = raw.slice(cut + 1, hash === -1 ? undefined : hash);
  const params = query ? query.split("&").filter(Boolean).length : 0;
  // Nothing to report: a bare `#fragment` (which a browser never even sends) shouldn't come back
  // claiming something was hidden.
  if (params === 0) return raw.slice(0, cut);
  return `${raw.slice(0, cut)}?<${params} param${params === 1 ? "" : "s"} redacted>`;
}

/**
 * A logger for one subsystem. The scope is a fixed-width column so a container's log reads as a
 * table and `grep ' http '` isolates one source.
 */
export function createLogger(scope) {
  const tag = String(scope || "app").padEnd(6);

  const write = (level, message, fields) => {
    if (!isEnabled(level)) return;
    const parts = [localTimestamp(), level.padEnd(5), tag, message];
    if (fields) {
      for (const [key, value] of Object.entries(fields)) {
        if (value === undefined) continue;
        parts.push(formatField(key, value));
      }
    }
    // Errors and warnings go to stderr so they can be separated from the access log by redirect
    // alone, and stand out when a container's output is interleaved.
    if (RANK.get(level) <= RANK.get("warn")) console.error(parts.join("  "));
    else console.log(parts.join("  "));
  };

  return {
    error: (message, fields) => write("error", message, fields),
    warn: (message, fields) => write("warn", message, fields),
    info: (message, fields) => write("info", message, fields),
    debug: (message, fields) => write("debug", message, fields),
    /** Picks the level at the call site, for the access log's status-dependent severity. */
    at: (level, message, fields) => write(level, message, fields),
  };
}
