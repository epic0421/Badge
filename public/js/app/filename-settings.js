// @ts-check
// The filename template, as the server holds it.
//
// The server holds one settings object (see ../../../src/settings/filename-settings.js), and this is
// the page's half of it: read it at boot, send changes on a debounce, and — the part a
// `localStorage` version never had to get right — put the panel back when the server says no. A save
// runs on the server's clock and can finish with every tab closed, so the thing that decides what the
// files are called has to be somewhere that's still there.
//
// That last part is the whole design. A panel that showed a name the server refused to store is worse
// than a panel that visibly failed: the user would press Download and get files named by settings they
// can see are not the ones on screen. So `known` is the last thing the server agreed to, every write
// sends a whole object (never a patch), and a failure re-adopts `known` rather than leaving the tiles
// where the user left them.
//
// Two tabs writing at once is last-write-wins, exactly as with the links box's draft: the server holds
// one object, has no version number, and has no way to tell one tab from another. That's the right
// answer here rather than a compromise — a template is one small thing a person sets and forgets, and
// merging two of them would mean guessing which of two orders the user meant.

import { requestJson } from "../lib/http.js";
// Relative, not the "@shared/" import-map specifier: this module is loaded directly by `node --test`.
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
 */
export function createFilenameSettingsSync({
  announce = () => {},
  onChanged = () => {},
  onSaved = () => {},
  setStatus = (/** @type {string} */ _message) => {},
  fetchImpl = (/** @type {string} */ url, /** @type {RequestInit | undefined} */ init) => fetch(url, init),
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
  /** True once a `GET` has landed, so a first paint can tell "defaults" from "not read yet". */
  let loaded = false;

  /**
   * Reads the server's settings and adopts them.
   *
   * Returns whether the panel changed. A server we can't see is not "the settings are the defaults" —
   * emptying a user's template because a request failed would be the one way to lose settings the
   * server still has.
   */
  async function adopt() {
    const answer = await requestJson(fetchImpl, "/filename-settings");
    if (!answer || answer.notFound) return false;
    if (answer.status >= 400) return false;

    const settings = normalizeSettings(answer.value);
    // A reply that isn't settings is a server we don't understand. Say so rather than quietly
    // rendering defaults over whatever the user had.
    if (!settings) {
      setStatus("The server didn't send back usable filename settings.");
      return false;
    }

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
   * @param {number} generation
   */
  async function send(settings, generation = ++writeGeneration) {
    // Checked here as well as there so a template the server would refuse never costs a round trip —
    // and so the sentence appears without the panel first looking like it took the change.
    const checked = normalizeSettings(settings);
    if (!checked) {
      restore("Those filename settings aren't valid.");
      return false;
    }

    const answer = await requestJson(fetchImpl, "/filename-settings", {
      method: "put",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(checked),
    });
    // A newer edit may already have been made while this request was on the wire. Its response is
    // stale even if it arrived last, and must not put the panel back or announce a success.
    if (generation !== writeGeneration) return false;

    if (!answer) {
      // Unreachable, not refused — and the difference is what the user does next. The panel goes back
      // to the last settings the server has, because those are the ones a download would use, and the
      // sentence says which of the two happened.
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
    // `localStorage` holds a string; anything else the caller hands over is already an object.
    if (typeof saved === "string") {
      try {
        saved = JSON.parse(saved);
      } catch {
        saved = null;
      }
    }
    const old = normalizeSettings(saved);
    if (!old) {
      // Nothing worth carrying, or nothing readable: the key is done with either way.
      remove();
      return false;
    }
    // The server already has a template — from this browser or another one. It wins, and the old copy
    // goes: keeping it would mean this question comes back on every load forever.
    if (hasStoredSettings()) {
      remove();
      return false;
    }

    const sent = await send(old);
    // Only delete the key once the server has it. A failed upload leaves the copy where it is, so the
    // next load gets another chance rather than silently settling for the defaults.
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
