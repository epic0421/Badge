// @ts-check
// One logging path for the whole server, shaped for `docker logs`.
//
// It exists because bare `console` calls have three problems under Docker: no timestamps of the
// app's own (Docker stamps them, but `node server.js` has none), no levels (so a genuine failure sits
// next to a startup banner and neither can be turned down), and no record of what the process was
// actually *configured* with — the first thing you want when a container misbehaves and you can't see
// its environment.
//
// Records are single lines of fixed-shape text rather than JSON. `docker logs` is read by a person in
// a terminal far more often than it is parsed, and `key=value` tails and greps cleanly either way:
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

/**
 * Extra facts for one record. Values are anything at all — `formatField` is what makes each one safe
 * to put on a single line, which is why the logger needs no type here.
 *
 * @typedef {Record<string, unknown>} Fields
 */

const LEVELS = ["quiet", "error", "warn", "info", "debug"];
const RANK = new Map(LEVELS.map((name, index) => [name, index]));
const DEFAULT_LEVEL = "info";

/**
 * A level's position in the ordering.
 *
 * Every name passed here came from `LEVELS` or was resolved against it, so the fallback is a
 * formality — but it keeps the comparisons below total instead of letting a missing entry turn into
 * `x <= undefined`, which is silently false and would drop lines.
 *
 * @param {string} name
 * @returns {number}
 */
function rankOf(name) {
  return RANK.get(name) ?? 0;
}

/**
 * Resolves `LOG_LEVEL`, falling back to the default when it's unset or unrecognised.
 *
 * Under the Node test runner (`NODE_TEST_CONTEXT` is set by the runner itself) the default
 * becomes `quiet`. The request and job logging fires on plenty of error paths that tests
 * exercise deliberately, and a wall of expected warnings makes real test output unreadable.
 * Setting `LOG_LEVEL` explicitly still wins, so a case can opt in.
 *
 * @param {unknown} raw
 * @returns {string}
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
 * tests, and for raising a live server to `debug` from a REPL.
 *
 * @param {unknown} name
 * @returns {boolean}
 */
export function setLevel(name) {
  const value = String(name ?? "").trim().toLowerCase();
  if (!RANK.has(value)) return false;
  current = value;
  return true;
}

/** @param {string} level @returns {boolean} */
export function isEnabled(level) {
  return rankOf(level) <= rankOf(current);
}

/**
 * A timestamp in the machine's local wall clock, with its UTC offset: `2026-12-10T00:22:01.318-08:00`.
 *
 * `toISOString()` is always UTC, so under a container whose `TZ` is set (which `config.js` does from
 * the `TZ` setting) the app's own clock reads eight hours off Docker's stamp and the operator's watch.
 * Shifting the instant by the offset first lets `toISOString()` do all the formatting; the `Z` it
 * appends is replaced by the real offset.
 */
/** @param {Date} [date] @returns {string} */
function localTimestamp(date = new Date()) {
  // getTimezoneOffset() is minutes *behind* UTC (Los Angeles in winter: +480), so flip the sign.
  const minutes = -date.getTimezoneOffset();
  const abs = Math.abs(minutes);
  const offset = `${minutes < 0 ? "-" : "+"}${String(abs / 60 | 0).padStart(2, "0")}:${String(abs % 60).padStart(2, "0")}`;
  return `${new Date(date.getTime() + minutes * 60_000).toISOString().replace("Z", "")}${offset}`;
}

/** @param {unknown} text @returns {string} */
function oneLine(text) {
  return String(text).replace(/\s*\n\s*/g, " ");
}

/**
 * Quotes only when the text would otherwise be ambiguous inside a space-separated line.
 *
 * @param {unknown} text
 * @returns {string}
 */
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
 *
 * @param {string} key
 * @param {unknown} value
 * @returns {string}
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
  // `JSON.stringify` covers the rest, but it throws on a BigInt and on a circular structure — and a
  // log line must never be the thing that takes a request down. Fall back to `String`, which answers
  // for both (a BigInt's digits, `[object Object]` for the cycle) and can't itself throw on them.
  let json;
  try {
    json = JSON.stringify(value);
  } catch {
    json = String(value);
  }
  return `${key}=${quote(oneLine(json))}`;
}

/**
 * Strips the query from a URL before it reaches a log line.
 *
 * Medal's CDN links carry a signature (`?auth=exp=…~hmac=…`) that authorises the download on its
 * own, so a log full of them is a log full of working links to other people's clips — and logs
 * get pasted into issues. The path still identifies the clip, which is all a log line needs.
 *
 * @param {unknown} raw
 * @returns {string}
 */
export function redactUrl(raw) {
  if (typeof raw !== "string" || raw === "") return String(raw ?? "");
  const cut = raw.search(/[?#]/);
  if (cut === -1) return raw;
  // Only what's between "?" and "#" is a query. A fragment is never sent to a server, so it carries
  // nothing a log line needs — dropping it also stops a bare `…#top` reading as one param called "top".
  const hash = raw.indexOf("#", cut);
  const query = raw.slice(cut + 1, hash === -1 ? undefined : hash);
  const params = query ? query.split("&").filter(Boolean).length : 0;
  // A bare `#fragment` has nothing to report and shouldn't claim something was hidden.
  if (params === 0) return raw.slice(0, cut);
  return `${raw.slice(0, cut)}?<${params} param${params === 1 ? "" : "s"} redacted>`;
}

/**
 * A logger for one subsystem. The scope is a fixed-width column so a container's log reads as a
 * table and `grep ' http '` isolates one source.
 *
 * @param {string} [scope]
 */
export function createLogger(scope) {
  const tag = String(scope || "app").padEnd(6);

  /** @param {string} level @param {string} message @param {Fields} [fields] */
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
    if (rankOf(level) <= rankOf("warn")) console.error(parts.join("  "));
    else console.log(parts.join("  "));
  };

  return {
    /** @param {string} message @param {Fields} [fields] */
    error: (message, fields) => write("error", message, fields),
    /** @param {string} message @param {Fields} [fields] */
    warn: (message, fields) => write("warn", message, fields),
    /** @param {string} message @param {Fields} [fields] */
    info: (message, fields) => write("info", message, fields),
    /** @param {string} message @param {Fields} [fields] */
    debug: (message, fields) => write("debug", message, fields),
    /**
     * Picks the level at the call site, for the access log's status-dependent severity.
     *
     * @param {string} level @param {string} message @param {Fields} [fields]
     */
    at: (level, message, fields) => write(level, message, fields),
  };
}
