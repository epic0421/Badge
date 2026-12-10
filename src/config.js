// Shared constants and environment configuration for the server.

import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const APP_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

/** Directories the static handler may serve from, in lookup order. */
export const PUBLIC_DIR = path.join(APP_ROOT, "public");
export const SHARED_DIR = path.join(APP_ROOT, "shared");

/**
 * Where saved clips are written. A bulk save drops each clip here as its own `.mp4`, so this is
 * the folder the user actually goes to for their files.
 *
 * It defaults to `<APP_ROOT>/downloads` so a plain `node server.js` just works with no setup.
 * Under Docker it's set to `/data/downloads`, which the Compose files in `docker/` bind-mount from
 * the host — the app directory itself is mounted read-only, so the output has to live somewhere
 * else.
 */
export const OUTPUT_DIR = process.env.OUTPUT_DIR || path.join(APP_ROOT, "downloads");

/** Number from an env var, falling back when it's unset, blank or not a usable number. */
function numberFromEnv(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

// A current desktop Chrome UA. Medal doesn't gate on it today, but it's cheap insurance
// against bot checks and matches the desktop markup the scraper expects.
export const USER_AGENT =
  process.env.USER_AGENT ||
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36";

export const PORT = numberFromEnv("PORT", 21475);

/**
 * Where a page we failed to parse is written for inspection. Defaults to the system temp dir
 * so it works when the app directory is mounted read-only (as it is in the Docker setup), and
 * stays outside `public/` so a dump of a Medal page can never be served to a browser.
 */
export const DEBUG_DIR = process.env.DEBUG_DIR || path.join(os.tmpdir(), "badge-debug");

/** How long Medal may take to answer before we give up on a request. */
export const FETCH_TIMEOUT_MS = numberFromEnv("FETCH_TIMEOUT_MS", 20_000);

/**
 * How many byte-range pieces of one clip the multipart proxy fetches ahead of the browser.
 * More lookahead hides more CDN latency but holds more memory in flight.
 */
export const LOOKAHEAD_PARTS = numberFromEnv("LOOKAHEAD", 8);

/** Ceiling on pieces already downloaded but not yet handed to the browser (default 48 MB). */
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
