// Shared constants and environment configuration for the server.

import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const APP_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

/** Directories the static handler may serve from, in lookup order. */
export const PUBLIC_DIR = path.join(APP_ROOT, "public");
export const SHARED_DIR = path.join(APP_ROOT, "shared");

/**
 * The settings that must carry a real value once they're declared at all.
 *
 * They're the ones where a blank is never deliberate: an empty `PORT` publishes nothing, an empty
 * `HOST` would be read as "every interface" by some tools and "nothing" by others, and an empty
 * `ALLOWED_HOSTS` or `TZ` reads like a mistake sitting next to the settings around it. `docker/.env`
 * is required and declares them, so a blank there is a half-edited file rather than a choice — and
 * the container would otherwise come up looking healthy while refusing every request, or quietly
 * stamping every batch folder in a zone the operator never picked.
 *
 * Absent is different from empty, and stays fine: running without Docker normally sets none of
 * them, and the defaults below are what that gets. `USER_AGENT` is deliberately left out of this
 * set — a blank one falls back to the default UA, which is itself a working value, so emptying the
 * line is a harmless way to say "use the default" rather than a mistake worth aborting over.
 */
const REQUIRED_WHEN_SET = new Set(["PORT", "HOST", "ALLOWED_HOSTS", "TZ"]);

/** Reads an env var, refusing a present-but-blank value for the settings that must carry one. */
function readSetting(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const value = raw.trim();
  if (value === "" && REQUIRED_WHEN_SET.has(name)) {
    // Thrown rather than logged-and-continued: a server that starts with a blank PORT looks healthy
    // from outside and fails every request, which is much slower to diagnose from `docker logs` than
    // a process that exits immediately and says why.
    throw new Error(`${name} is set but empty. Remove the line to use the default, or give it a value.`);
  }
  return value === "" ? fallback : value;
}

/** Number from an env var, falling back when it's unset, blank or not a usable number. */
function numberFromEnv(name, fallback) {
  const value = Number(readSetting(name, fallback));
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

/**
 * A current desktop Chrome UA, named so the startup log and the docs can point at one value
 * instead of repeating a literal. It's what `USER_AGENT` falls back to.
 *
 * Medal doesn't gate on it today, but it's cheap insurance against bot checks and matches the
 * desktop markup the scraper expects.
 */
export const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36";

export const USER_AGENT = readSetting("USER_AGENT", DEFAULT_USER_AGENT);

export const PORT = numberFromEnv("PORT", 21475);

/**
 * The interface the server listens on.
 *
 * Loopback by default, because the app has no login: the `Host` check stops a stranger's browser from
 * driving it, but it can't stop a machine that reaches the port at all, and an IP literal always passes
 * that check. Binding to every interface is a deliberate act, so it has to be asked for — the Docker
 * image asks for it, since the container's own network namespace is the boundary there and publishing
 * is what Compose's `BIND_ADDRESS` controls.
 *
 * A name is allowed (`HOST=badge.local`) and resolved by Node; a name that doesn't resolve is a startup
 * failure rather than a server that silently came up on nothing.
 */
export const HOST = readSetting("HOST", "127.0.0.1");

/**
 * Hostnames accepted in the `Host` header, comma-separated.
 *
 * `localhost` is the default rather than nothing: it's already always accepted regardless of this
 * list (see `hostIsAllowed` in server.js), so the default adds no exposure while making the
 * setting's shape obvious in `.env`. Add the real names you use — a reverse proxy forwards the
 * browser's `Host` untouched, so an unlisted name is refused as `bad host`.
 */
export const DEFAULT_ALLOWED_HOSTS = "localhost";
export const ALLOWED_HOSTS = readSetting("ALLOWED_HOSTS", DEFAULT_ALLOWED_HOSTS);

/**
 * Where saved clips are written. A bulk save drops each clip here as its own `.mp4`, so this is
 * the folder the user actually goes to for their files.
 *
 * It defaults to `<APP_ROOT>/downloads` so a plain `node server.js` just works with no setup.
 * Under Docker it's set to `/data/downloads`, which the Compose files in `docker/` bind-mount from
 * the host — the app directory itself is mounted read-only, so the output has to live somewhere
 * else.
 */
export const OUTPUT_DIR = readSetting("OUTPUT_DIR", path.join(APP_ROOT, "downloads"));

/**
 * Where the server keeps its own small state.
 *
 * The clip queue is *not* in it — that's memory only, and a restart empties it (see
 * `src/collection/store.js`). The folder stays because it's where a settings file the user *should*
 * keep belongs, and because the Docker bind mount and the `mkdir -p downloads state` setup step are
 * already there for it.
 *
 * Separate from `OUTPUT_DIR` on purpose: that folder is the user's, full of the clips they asked for,
 * and they should be able to clear it without losing anything the server cares about, or vice versa.
 *
 * Defaults to `<APP_ROOT>/data`. Under Docker it's `/data/state`, which the Compose files
 * bind-mount from the host — the app directory is mounted read-only, so anything the server writes has
 * to live on a writable mount or the write fails.
 */
export const DATA_DIR = readSetting("DATA_DIR", path.join(APP_ROOT, "data"));

/**
 * Where a page we failed to parse is written for inspection. Defaults to the system temp dir
 * so it works when the app directory is mounted read-only (as it is in the Docker setup), and
 * stays outside `public/` so a dump of a Medal page can never be served to a browser.
 */
export const DEBUG_DIR = readSetting("DEBUG_DIR", path.join(os.tmpdir(), "badge-debug"));

/** How long Medal may take to answer before we give up on a request. */
export const FETCH_TIMEOUT_MS = numberFromEnv("FETCH_TIMEOUT_MS", 20_000);

/**
 * How many byte-range pieces of one clip the multipart download fetches ahead of the writer.
 * More lookahead hides more CDN latency but holds more memory in flight.
 */
export const LOOKAHEAD_PARTS = numberFromEnv("LOOKAHEAD", 8);

/** Ceiling on pieces already downloaded but not yet written to disk (default 48 MB). */
export const MAX_BUFFERED_BYTES = numberFromEnv("BUFFER_BYTES", 48 << 20);

/** Ceiling on simultaneous CDN sockets (also the number of clips that can download at once). */
export const CDN_CONNECTIONS = numberFromEnv("CDN_CONNECTIONS", 8);

/**
 * How many clips the /download route writes to disk at once. A small clip uses a single CDN
 * socket, so running strictly one-at-a-time leaves the rest idle; a window of these overlaps
 * those fetches. The CDN socket pool (`CDN_CONNECTIONS`) still caps real concurrency, so this is
 * an upper bound on simultaneous files, not a guarantee.
 */
export const SAVE_CONCURRENCY_CLIPS = numberFromEnv("SAVE_CONCURRENCY", 4);

/**
 * The timezone the server reports dates in, and the one it stamps a batch folder with when the
 * browser didn't send its own offset.
 *
 * The default is the machine's own zone rather than a name written into this file. A hardcoded
 * default meant a fresh `node server.js` stamped every batch folder in Los Angeles no matter who ran
 * it, and the only way to find out was to notice the folder names were hours out. `Intl` reads the
 * same thing `date` does — `TZ` if the environment sets it, otherwise the system's zone file — so
 * the default is now "whatever you already told this machine".
 *
 * Docker is unaffected in practice: `docker/.env` is required and sets `TZ` explicitly, so the
 * container never reaches the default. That matters, because the container's own zone *is* UTC and
 * inheriting it would quietly re-date every install.
 *
 * Assigning `process.env.TZ` below, at import time, is what makes the answer take effect: Node reads
 * `TZ` lazily on the first date formatting and caches it, so this has to run before anything builds a
 * date string. An unrecognised name would silently fall back to UTC, so it's checked first.
 */
export const DEFAULT_TIMEZONE = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

function resolveTimezone() {
  const requested = readSetting("TZ", DEFAULT_TIMEZONE);
  try {
    // The only portable way to ask whether a zone name is real: Intl throws on a bad one, while
    // Date would quietly keep using UTC and every batch folder would be stamped hours out.
    new Intl.DateTimeFormat("en-US", { timeZone: requested }).format(new Date());
  } catch {
    console.error(`TZ="${requested}" is not a recognised timezone — using ${DEFAULT_TIMEZONE}`);
    return DEFAULT_TIMEZONE;
  }
  return requested;
}

export const TIMEZONE = resolveTimezone();
process.env.TZ = TIMEZONE;
