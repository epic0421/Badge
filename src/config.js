// @ts-check

import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const APP_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

/** Configuration error reported by the launcher. */
export class ConfigError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = "ConfigError";
  }
}

/** Static directories, in lookup order. */
export const PUBLIC_DIR = path.join(APP_ROOT, "public");
export const SHARED_DIR = path.join(APP_ROOT, "shared");

/** Settings that reject an explicitly blank value. */
const REQUIRED_WHEN_SET = new Set(["PORT", "HOST", "ALLOWED_HOSTS", "TZ"]);

/**
 * Read an environment setting, applying its fallback.
 *
 * @template T
 * @param {string} name
 * @param {T} fallback
 * @returns {string | T}
 */
function readSetting(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const value = raw.trim();
  if (value === "" && REQUIRED_WHEN_SET.has(name)) {
    throw new ConfigError(
      `${name} is set but empty. Remove the line to use the default, or give it a value.`,
    );
  }
  return value === "" ? fallback : value;
}

/**
 * Read a positive integer accepted by AbortSignal.timeout, falling back for invalid values.
 * Node requires an integer no greater than 4,294,967,295 ms.
 *
 * @param {string} name
 * @param {number} fallback
 */
function numberFromEnv(name, fallback) {
  const value = Number(readSetting(name, fallback));
  return Number.isInteger(value) && value > 0 && value <= 4_294_967_295 ? value : fallback;
}

/**
 * Read a positive whole-number setting, falling back for invalid values.
 * @param {string} name
 * @param {number} fallback
 */
function positiveIntegerFromEnv(name, fallback) {
  const value = Number(readSetting(name, fallback));
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

/**
 * Read a bounded integer or throw a configuration error.
 *
 * @param {string} name
 * @param {number} fallback
 * @param {{ min: number, max: number }} bounds
 */
function intFromEnv(name, fallback, { min, max }) {
  const raw = readSetting(name, fallback);
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new ConfigError(`${name} must be a whole number between ${min} and ${max} (got "${raw}").`);
  }
  return value;
}

/** Default desktop Chrome user agent. */
export const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36";

export const USER_AGENT = readSetting("USER_AGENT", DEFAULT_USER_AGENT);

export const PORT = intFromEnv("PORT", 21475, { min: 1, max: 65535 });

/** Listen interface. */
export const HOST = readSetting("HOST", "127.0.0.1");

/** Accepted Host header names. */
export const DEFAULT_ALLOWED_HOSTS = "localhost";
export const ALLOWED_HOSTS = readSetting("ALLOWED_HOSTS", DEFAULT_ALLOWED_HOSTS);

/** Download output directory. */
export const OUTPUT_DIR = readSetting("OUTPUT_DIR", path.join(APP_ROOT, "downloads"));

/** Persistent state directory. */
export const DATA_DIR = readSetting("DATA_DIR", path.join(APP_ROOT, "data"));

/** Debug dump directory. */
export const DEBUG_DIR = readSetting("DEBUG_DIR", path.join(os.tmpdir(), "badge-debug"));

/** Medal request timeout in milliseconds. */
export const FETCH_TIMEOUT_MS = numberFromEnv("FETCH_TIMEOUT_MS", 20_000);

/** Byte-range lookahead count. */
export const LOOKAHEAD_PARTS = intFromEnv("LOOKAHEAD", 8, { min: 1, max: 64 });

/** Buffered-byte ceiling. */
export const MAX_BUFFERED_BYTES = intFromEnv("BUFFER_BYTES", 48 << 20, { min: 1 << 20, max: Number.MAX_SAFE_INTEGER });

/** CDN socket ceiling. */
export const CDN_CONNECTIONS = intFromEnv("CDN_CONNECTIONS", 8, { min: 1, max: 64 });

/** Concurrent clip writes per batch. */
export const SAVE_CONCURRENCY_CLIPS = intFromEnv("SAVE_CONCURRENCY", 4, { min: 1, max: 64 });

/** Sustained requests per second; zero disables limiting. */
export const RATE_LIMIT_PER_SECOND = rateLimitFromEnv("RATE_LIMIT_PER_SECOND", 30);

/** Request burst capacity. */
export const RATE_LIMIT_BURST = positiveIntegerFromEnv("RATE_LIMIT_BURST", 200);

/**
 * Read a rate that permits zero to disable limiting.
 *
 * @param {string} name
 * @param {number} fallback
 */
function rateLimitFromEnv(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const value = raw.trim().toLowerCase();
  if (value === "off" || value === "disabled" || value === "0") return 0;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/** Default server timezone. */
export const DEFAULT_TIMEZONE = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

function resolveTimezone() {
  const requested = readSetting("TZ", DEFAULT_TIMEZONE);
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: requested }).format(new Date());
  } catch {
    console.error(`TZ="${requested}" is not a recognised timezone — using ${DEFAULT_TIMEZONE}`);
    return DEFAULT_TIMEZONE;
  }
  return requested;
}

export const TIMEZONE = resolveTimezone();
process.env.TZ = TIMEZONE;
