// @ts-check
// One way to ask "what does this instant look like on that zone's wall clock?", used by both ends.
//
// A zone is named, never measured. A UTC *offset* is a fact about one moment, not about a place:
// America/Los_Angeles is −8 in January and −7 in July, so a clip recorded in July and named in
// December (or vice versa) came out an hour out whenever the page sent `getTimezoneOffset()`. An
// IANA name is the only thing that carries the whole rule, including the daylight-saving switch, so
// it's what travels between the page and the server and what `Intl` is asked to apply.
//
// Plain ESM with no runtime imports, like the rest of this folder, so Node and the page load the
// same module (see docs/development.md).

/** The zone every fallback lands on. */
export const UTC = "UTC";

/**
 * A zone name long enough to be a real one is `Europe/Busingen` at 15 characters; the IANA database's
 * longest is well under 40. Anything much longer is a probe, not a zone, and isn't worth handing to
 * `Intl`.
 */
const MAX_NAME_CHARS = 64;

/**
 * `Intl.DateTimeFormat` is not cheap to build, and a batch of a thousand clips asks the same question
 * a thousand times. Keyed by zone name, which is one entry per client in practice — hence the cap,
 * so a scripted client spraying valid zone names can't grow this without bound.
 */
const MAX_CACHED_FORMATTERS = 64;
/** @type {Map<string, Intl.DateTimeFormat>} */
const formatters = new Map();

/**
 * True when `name` is a zone this runtime can actually resolve.
 *
 * `Intl` is the only portable oracle: `Date` quietly keeps using UTC for a name it doesn't know,
 * which is exactly the failure that would stamp every folder an hour (or a day) out and say nothing.
 * Constructing the formatter is what throws, so this asks the same question the formatter will.
 *
 * @param {unknown} name
 * @returns {boolean}
 */
export function isValidTimeZone(name) {
  if (typeof name !== "string") return false;
  const trimmed = name.trim();
  if (trimmed === "" || trimmed.length > MAX_NAME_CHARS) return false;
  try {
    makeFormatter(trimmed);
    return true;
  } catch {
    return false;
  }
}

/**
 * `name` if it's a usable zone, `fallback` if it isn't.
 *
 * @param {unknown} name
 * @param {string} [fallback]
 * @returns {string}
 */
export function resolveTimeZone(name, fallback = UTC) {
  if (!isValidTimeZone(name)) return fallback;
  return /** @type {string} */ (/** @type {unknown} */ (name.trim()));
}

/**
 * The zone this runtime is in, by name — what a page sends in `x-badge-tz` and what a server uses
 * when nobody told it otherwise.
 *
 * `resolvedOptions()` is the only portable way to ask; `Date`'s own offset would be the minute figure
 * this replaced, and it's the thing that couldn't describe a zone that changes its clocks.
 *
 * @returns {string}
 */
export function localTimeZone() {
  return resolveTimeZone(Intl.DateTimeFormat().resolvedOptions().timeZone, UTC);
}

/**
 * The wall-clock fields of `date` in `timeZone`, each zero-padded.
 *
 * `hourCycle: "h23"` is what keeps midnight `00` rather than `12` — a filename that reads
 * `12.00.00` for midnight is a filename that collides with noon. `en-US` is chosen only because it
 * always yields four-digit years and two-digit months; every field is read out of
 * `formatToParts` rather than parsed out of the formatted string, so the locale's ordering and
 * punctuation never reach the name.
 *
 * @param {Date} date
 * @param {string} timeZone
 * @returns {{ year: string, month: string, day: string, hour: string, minute: string, second: string }}
 */
export function zonedParts(date, timeZone) {
  const parts = makeFormatter(timeZone).formatToParts(date);
  /** @type {Record<string, string>} */
  const found = {};
  for (const part of parts) if (part.type !== "literal") found[part.type] = part.value;

  // A year is padded to four rather than trusted: `numeric` gives "2026" today, but a date far
  // enough in the past or future would come back shorter and mis-align every format that reads it.
  return {
    year: (found.year ?? "").padStart(4, "0"),
    month: (found.month ?? "").padStart(2, "0"),
    day: (found.day ?? "").padStart(2, "0"),
    hour: (found.hour ?? "").padStart(2, "0"),
    minute: (found.minute ?? "").padStart(2, "0"),
    second: (found.second ?? "").padStart(2, "0"),
  };
}

/** @param {string} timeZone @returns {Intl.DateTimeFormat} */
function makeFormatter(timeZone) {
  const cached = formatters.get(timeZone);
  if (cached) return cached;
  const built = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  if (formatters.size >= MAX_CACHED_FORMATTERS) formatters.clear();
  formatters.set(timeZone, built);
  return built;
}
