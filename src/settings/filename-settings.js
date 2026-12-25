// @ts-check

import fs from "node:fs";
import path from "node:path";

import { DATA_DIR } from "../config.js";
import { createLogger } from "../log.js";
import { DEFAULT_SETTINGS, validateSettings } from "../../shared/filename.js";

/** @typedef {import("../../shared/filename.js").FilenameSettings} FilenameSettings */

const log = createLogger("settings");

/** Where the singleton persists. The Compose files bind-mount this folder read-write. */
export const SETTINGS_FILE = path.join(DATA_DIR, "settings.json");

/** How many unreadable settings files to keep. See `preserveUnreadable`. */
const MAX_CORRUPT_BACKUPS = 3;

/**
 * The settings as they sit on disk, so a caller can't be handed the stored object to write into.
 *
 * @param {FilenameSettings} settings
 * @returns {FilenameSettings}
 */
const copy = (settings) => ({
  order: [...settings.order],
  enabled: [...settings.enabled],
  dateFormat: settings.dateFormat,
});

/**
 * The store.
 *
 * @param {{ file?: string | null }} [options] `file` to persist to, or null for a purely in-memory
 *   store (what the tests use when they only care about validation). A new instance re-reads the
 *   file, which is what "survives a restart" means here.
 */
export function createFilenameSettingsStore({ file = SETTINGS_FILE } = {}) {
  /** The settings this instance serves. Always valid — nothing reaches here that didn't validate. */
  /** @type {FilenameSettings} */
  let current = copy(DEFAULT_SETTINGS);

  load();

  /**
   * Reads the file once, at boot. Every outcome except an unparseable file keeps the defaults and
   * carries on; only that one is data worth rescuing.
   */
  function load() {
    if (!file) return;
    let raw;
    try {
      raw = fs.readFileSync(file, "utf8");
    } catch (/** @type {any} */ error) {
      if (error?.code !== "ENOENT") log.warn("could not read the settings file, using the defaults", { file, error });
      return;
    }

    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      preserveUnreadable("not valid JSON");
      return;
    }

    const checked = validateSettings(parsed);
    if (!checked.ok) {
      log.warn("the settings file was not a settings object, using the defaults", { file, reason: checked.message });
      return;
    }
    current = checked.settings;
  }

  /**
   * Moves an unreadable settings file to a timestamped sibling, so the next write doesn't clobber
   * data we couldn't read. If the move itself fails (permissions, a vanished file) that's logged and
   * we still start with the defaults — a preference file is not a reason the server can't start.
   *
   * Only the newest few rescues are kept. A file that goes unreadable once and then keeps starting
   * with defaults produces one sibling per restart forever, in the folder the user bind-mounted for
   * their clips. The newest is the one worth looking at, so older ones go.
   *
   * @param {string} reason
   */
  function preserveUnreadable(reason) {
    if (!file) return;
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const aside = `${file}.corrupt-${process.pid}-${stamp}`;
    try {
      fs.renameSync(file, aside);
      log.warn("settings file was unreadable, moved aside", { file, aside, reason });
      pruneUnreadable();
    } catch (/** @type {any} */ error) {
      log.warn("could not move the unreadable settings file aside", { file, reason, error });
    }
  }

  /**
   * The timestamp a rescue name carries, for sorting. `preserveUnreadable` writes
   * `<name>.corrupt-<pid>-<stamp>`, and the pid's length varies between boots, so comparing whole
   * names sorts by pid first — a rescue from pid 99999 would outrank a later one from pid 1234, and
   * pruning could delete the file we just moved aside. The stamp is a fixed-width ISO string, so the
   * text after the pid sorts in the order the rescues happened.
   *
   * @param {string} name
   * @returns {string}
   */
  function rescueStamp(name) {
    const match = /\.corrupt-\d+-(.+)$/.exec(name);
    return match ? match[1] : name;
  }

  /**
   * Deletes all but the newest `MAX_CORRUPT_BACKUPS` rescued files.
   *
   * Sorted by the timestamp in the name rather than by mtime: the name carries the time the rename
   * used, so the sort is the order the rescues happened in and doesn't depend on the filesystem
   * keeping a modification time we could trust.
   *
   */
  function pruneUnreadable() {
    if (!file) return;
    try {
      const siblings = fs
        .readdirSync(path.dirname(file))
        .filter((name) => name.startsWith(`${path.basename(file)}.corrupt-`))
        .sort((a, b) => (rescueStamp(a) < rescueStamp(b) ? -1 : rescueStamp(a) > rescueStamp(b) ? 1 : 0));
      const stale = siblings.slice(0, Math.max(0, siblings.length - MAX_CORRUPT_BACKUPS));
      for (const name of stale) fs.rmSync(path.join(path.dirname(file), name), { force: true });
      if (stale.length) {
        log.info("pruned old settings backups", { file, pruned: stale.length, kept: siblings.length - stale.length });
      }
    } catch (/** @type {any} */ error) {
      log.warn("could not prune the unreadable settings backups", { file, error });
    }
  }

  /**
   * Serialises the settings to disk atomically: write a temp file, then rename over the target.
   *
   * Returns whether the write landed, so the route can be honest about what it stored. A rename
   * within one directory is atomic on any filesystem Docker or a plain host will use, so a crash
   * mid-write leaves either the old file or the new one — never the half-file that `load` would
   * then have to rescue.
   */
  /** @param {FilenameSettings} settings */
  function writeSync(settings) {
    if (!file) return true;
    const body = `${JSON.stringify(settings, null, 2)}\n`;
    const tmp = `${file}.${process.pid}.tmp`;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(tmp, body, { mode: 0o600 });
      fs.renameSync(tmp, file);
      return true;
    } catch (/** @type {any} */ error) {
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
      }
      log.error("could not save the filename settings", { file, error });
      return false;
    }
  }

  return {
    /** The settings, as a copy — the stored object is never handed out to be written into. */
    get() {
      return copy(current);
    },

    /**
     * Checks `raw`, and stores it if it's valid.
     *
     * Returns `{ ok, settings, message, status }`: `settings` is what the server now holds, and
     * `message` is the sentence the route should carry. The write happens only after the check, so a
     * refused body or a failed disk write leaves the stored settings untouched — that's what lets
     * the page put its panel back.
     *
     * @param {unknown} raw
     * @returns {{ ok: true, settings: FilenameSettings } | { ok: false, message: string, settings: FilenameSettings, status: 400 | 500 }}
     */
    set(raw) {
      const checked = validateSettings(raw);
      if (!checked.ok) return { ok: false, message: checked.message, settings: copy(current), status: 400 };

      const saved = writeSync(checked.settings);
      if (!saved) {
        return {
          ok: false,
          message: "The filename settings couldn't be saved to disk. Your previous settings are still in use.",
          settings: copy(current),
          status: 500,
        };
      }
      current = checked.settings;
      log.info("filename settings saved", {
        file: file ?? "(memory)",
        order: current.order.join(","),
        enabled: current.enabled.length,
        dateFormat: current.dateFormat,
        saved,
      });
      return { ok: true, settings: copy(current) };
    },
  };
}

/** The one store this instance serves. */
export const filenameSettings = createFilenameSettingsStore();
