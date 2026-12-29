// @ts-check

import { requestJson } from "../lib/http.js";
import { DEFAULT_SETTINGS, normalizeSettings } from "../../../shared/filename.js";

/**
 * How long a pause in fiddling has to be before the settings are worth a request.
 *
 * Longer than the links box's debounce, because a template is changed by dragging a tile — a gesture
 * that comes in bursts (drag, look at the preview, drag again) and where nothing is lost by waiting.
 */
const DEBOUNCE_MS = 300;

/**
 * The `localStorage` key the settings lived under before they moved to the server.
 *
 * Exported so the page can delete it after the one-time migration (see `migrate` below).
 */
export const LEGACY_STORAGE_KEY = "medal.filenameParts";

/** @typedef {import("../../../shared/filename.js").FilenameSettings} Settings */

/** A copy, so what the panel renders and what this module compares can never be the same object. */
const copy = (/** @type {Settings} */ settings) => ({
  order: [...settings.order],
  enabled: [...settings.enabled],
  dateFormat: settings.dateFormat,
});

const same = (/** @type {Settings} */ a, /** @type {Settings} */ b) =>
  a.dateFormat === b.dateFormat &&
  a.order.join() === b.order.join() &&
  a.enabled.slice().sort().join() === b.enabled.slice().sort().join();

/**
 * The page's half of the settings: when to read, when to write, and what to do when a write fails.
 *
 * Collaborators come in as arguments so this can be driven from a test with no page:
 *   `announce`  — tell sibling tabs the settings changed (the tab bridge's `announceFilename`)
 *   `onChanged` — called after the settings have been replaced (boot, a sibling, a failed write), so
 *                 the panel can repaint from what the server holds
 *   `onSaved`   — called after the server has *accepted* a write, so the drawer can say "Saved". It's
 *                 separate from `onChanged` because a repaint also happens when a write is refused,
 *                 and congratulating the user for that would be the worst possible timing.
 *   `setStatus` — put a sentence in the status line when the server refuses
 *   `requestTimeoutMs` — deadline for server reads and the boot migration write
 */
export function createFilenameSettingsSync({
  announce = () => {},
  onChanged = () => {},
  onSaved = () => {},
  setStatus = (/** @type {string} */ _message) => {},
  fetchImpl = (/** @type {string} */ url, /** @type {RequestInit | undefined} */ init) => fetch(url, init),
  requestTimeoutMs = 0,
} = {}) {
  /** @type {Settings} */
  let current = copy(DEFAULT_SETTINGS);
  /** The settings the server last agreed to. A failed write puts the panel back to this. */
  let known = copy(DEFAULT_SETTINGS);
  /** The pending debounced write, or null. */
  /** @type {ReturnType<typeof setTimeout> | null} */
  let timer = null;
  /** Invalidates responses from writes superseded by a newer edit. */
  let writeGeneration = 0;
  /** Number of writes on the wire or queued behind another write. */
  let inFlight = 0;
  /** Serializes PUTs so the server applies edits in the order the user made them. */
  /** @type {Promise<void>} */
  let writeTail = Promise.resolve();
  /** True once a `GET` has landed, so a first paint can tell "defaults" from "not read yet". */
  let loaded = false;
  /** A failed or unusable read must not be mistaken for an empty server settings object. */
  let readFailed = false;

  /**
   * Reads the server's settings and adopts them.
   *
   * Returns whether the panel changed. A server we can't see is not "the settings are the defaults" —
   * emptying a user's template because a request failed would be the one way to lose settings the
   * server still has.
   */
  async function adopt() {
    const generation = writeGeneration;
    const writePending = inFlight > 0 || timer !== null;
    const answer = await requestJson(fetchImpl, "/filename-settings", undefined, { timeoutMs: requestTimeoutMs });
    if (!answer || answer.notFound) {
      readFailed = true;
      return false;
    }
    if (answer.status >= 400) {
      readFailed = true;
      return false;
    }
    if (writePending || generation !== writeGeneration || timer !== null || inFlight > 0) return false;

    const settings = normalizeSettings(answer.value);
    if (!settings) {
      readFailed = true;
      setStatus("The server didn't send back usable filename settings.");
      return false;
    }

    readFailed = false;
    loaded = true;
    known = copy(settings);
    if (same(current, settings)) return false;
    current = settings;
    onChanged();
    return true;
  }

  /**
   * Schedules a write of `settings`.
   *
   * The panel calls this for every drag, click and dropdown change; the burst of a single drag costs
   * one request. The panel is left showing `settings` while it waits — a preview that snapped back on
   * every keystroke would make the panel feel broken.
   */
  function change(/** @type {Settings} */ settings) {
    current = copy(settings);
    onChanged();
    const generation = ++writeGeneration;
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      void send(current, generation);
    }, DEBOUNCE_MS);
  }

  /**
   * Writes `settings` immediately, for a change the user made with a button rather than a drag.
   *
   * Reset is the case that matters: a reset that waited on a debounce would leave a window in which a
   * reload (or a second tab) still found the old template, and a panel that had just been reset
   * refilling itself reads as the button having failed.
   */
  async function set(/** @type {Settings} */ settings) {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    return send(settings, ++writeGeneration);
  }

  /**
   * Sends the whole object and adopts whatever the server says it stored.
   *
   * The reply is the authority, not the body we sent: if the server stored something else, the panel
   * shows what the server has, because that's what the next file will be named by.
   *
   * @param {Settings} settings
   * @param {number} [generation]
   */
  async function send(settings, generation = ++writeGeneration) {
    const checked = normalizeSettings(settings);
    if (!checked) {
      restore("Those filename settings aren't valid.");
      return false;
    }

    inFlight += 1;
    const run = async () => {
      let answer;
      try {
        answer = await requestJson(fetchImpl, "/filename-settings", {
          method: "put",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(checked),
        }, { timeoutMs: requestTimeoutMs });
      } finally {
        inFlight -= 1;
      }
      if (generation !== writeGeneration) return false;

      if (!answer) {
        restore("Couldn't reach the server — your file names are still the ones it has.");
        return false;
      }
      if (answer.status >= 400) {
        restore(answer.message || "The server wouldn't take those filename settings.");
        return false;
      }

      const stored = normalizeSettings(answer.value);
      if (!stored) {
        restore("The server didn't send back usable filename settings.");
        return false;
      }

      known = copy(stored);
      loaded = true;
      if (!same(current, stored)) {
        current = stored;
        onChanged();
      }
      announce();
      onSaved();
      return true;
    };
    const result = writeTail.then(run, run);
    writeTail = result.then(() => undefined, () => undefined);
    return result;
  }

  /** Puts the panel back on the last settings the server agreed to, and says why. */
  function restore(/** @type {string} */ message) {
    current = copy(known);
    setStatus(message);
    onChanged();
  }

  /**
   * The settings the panel should be drawing.
   *
   * Before the first `GET` lands this is the defaults — which is right, because it's what the markup
   * was written in, and what the server answers with when nothing is stored.
   */
  function get() {
    return copy(current);
  }

  /** Whether a `GET` has landed. The panel uses it to decide whether Reset can mean anything yet. */
  function isLoaded() {
    return loaded;
  }

  /**
   * One-time migration from the `localStorage` copy.
   *
   * The settings lived there until they moved here, and a user who'd spent time getting their template
   * right shouldn't lose it to an upgrade. But the server wins the moment both exist: `localStorage`
   * is per browser, and the whole point of the move is that two browsers on one machine get one
   * template. So this only uploads when the server holds nothing at all — and deletes the key either
   * way, so the check runs once and the stale copy can't come back.
   *
   * Returns whether the old settings were carried over.
   *
   * @param {{ read: () => unknown, remove: () => void }} storage
   */
  async function migrate({ read, remove }) {
    let saved = read();
    if (typeof saved === "string") {
      try {
        saved = JSON.parse(saved);
      } catch {
        saved = null;
      }
    }
    const old = normalizeSettings(saved);
    if (!old) {
      remove();
      return false;
    }
    if (readFailed) return false;
    if (hasStoredSettings()) {
      remove();
      return false;
    }

    const sent = await send(old);
    if (sent) remove();
    return sent;
  }

  /**
   * True once a `GET` has answered with something other than the defaults.
   *
   * "Nothing stored" and "the defaults" are the same answer from the route's point of view, and
   * indistinguishable from the page's — which is fine, because a server holding the defaults is a
   * server with nothing worth keeping, and uploading over it is exactly the migration we want.
   */
  function hasStoredSettings() {
    return loaded && !same(known, DEFAULT_SETTINGS);
  }

  /** Test hook: forget the pending write. */
  function stop() {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  }

  return { adopt, change, set, get, isLoaded, migrate, stop };
}
