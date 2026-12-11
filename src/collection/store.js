// The collection store: the grid, held on the server, one per instance.
//
// The page used to keep its clip list in web storage and copy it between tabs, which meant the
// browser was the source of truth for something the server had to be told about anyway — a save
// carries its own clip list, and a tab that joined mid-batch needed it. Holding the collection here
// instead makes the page a renderer of server state: `GET /collection` answers "what's on screen",
// and a tab that opens, reloads, or was never there at all gets the same answer.
//
// There is exactly one grid. It used to be keyed by a cookie so each browser had its own, which
// bought one thing — Chrome and Firefox on the same machine didn't share a list — at the cost of an
// identity cookie, a per-client cap, an idle sweep, and a set of tests whose only job was to prove
// one browser couldn't see another's grid. The app has no login and binds to loopback by default, so
// "whoever can reach the port" is already the reach; a second browser on the same machine is the
// same person. The grid now lives in one JSON file and survives a restart, which the per-browser
// version could not.
//
// What's stored is deliberately the *display* state (title, thumbnail, size, whether it's ticked)
// and not the *work* state. Sizes and links are expensive to obtain, so they're worth keeping; a
// running scrape or save is a job with its own store and its own rules, and this module knows
// nothing about either.

import fs from "node:fs";
import path from "node:path";

import { DATA_DIR } from "../config.js";
import { createLogger } from "../log.js";
import { sanitizeCard } from "./cards.js";

const log = createLogger("collection");

// A profile can be a thousand clips, and each card is a few hundred bytes once truncated, so the
// cap is generous. It exists because the body limit alone doesn't bound the *total*: a scripted
// client could keep appending. Past the cap, the oldest entries are dropped rather than the whole
// write refused — losing the tail of a list beats losing the list.
export const MAX_CARDS = 5_000;

/** Where the singleton persists. The Compose files bind-mount this folder read-write. */
export const COLLECTION_FILE = path.join(DATA_DIR, "collection.json");

/**
 * The store.
 *
 * @param file where to persist, or null for a purely in-memory store (what the tests use, so they
 *             never touch a real data directory).
 */
export function createCollectionStore({ file = null } = {}) {
  /** The grid, in the order the page sent it. This copy is authoritative between writes. */
  let cards = [];

  // A write is scheduled rather than immediate: the page already debounces its own pushes, and a
  // five-thousand-card grid serialised is a few MB, so coalescing a burst of ticks into one disk
  // write keeps the event loop free. `pending` is the queued timer, or null.
  let pending = null;
  const WRITE_DEBOUNCE_MS = 250;

  if (file) load();

  /** Reads the file once, at boot. A missing or unreadable file just means an empty grid. */
  function load() {
    let raw;
    try {
      raw = fs.readFileSync(file, "utf8");
    } catch {
      return; // no file yet (or unreadable): start empty, the first write creates it
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      log.warn("collection file is not valid JSON, starting empty", { file });
      return;
    }
    cards = cap(Array.isArray(parsed) ? parsed : []);
  }

  /** Sanitises and caps a list the way every write must. */
  function cap(input) {
    const stored = [];
    for (const card of input) {
      if (stored.length >= MAX_CARDS) break;
      const clean = sanitizeCard(card);
      if (clean) stored.push(clean);
    }
    return stored;
  }

  /** Serialises the grid to disk atomically: write a temp file, then rename over the target. */
  function writeSync() {
    if (!file) return;
    const body = JSON.stringify(cards);
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      // Same directory, so the rename is atomic on any filesystem Docker or a plain host will use;
      // a crash mid-write leaves either the old file or the new one, never a half-written grid.
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, body, { mode: 0o600 });
      fs.renameSync(tmp, file);
    } catch (error) {
      // The grid is a convenience, not a database: a failed write costs the user their list on the
      // next restart, not the clips they've already saved. Surface it, keep serving from memory.
      log.error("could not save the collection", { file, error });
    }
  }

  /** Queues a debounced write. Repeated calls before the timer fires collapse into one. */
  function scheduleWrite() {
    if (!file) return;
    if (pending) clearTimeout(pending);
    pending = setTimeout(() => {
      pending = null;
      writeSync();
    }, WRITE_DEBOUNCE_MS);
    // Don't hold the process open just to persist a grid; shutdown() flushes explicitly.
    pending.unref?.();
  }

  /** The stored cards, or [] when the grid is empty. */
  function get() {
    return cards;
  }

  /**
   * Replaces the grid wholesale.
   *
   * Wholesale rather than merged, because the page is the only writer and it always sends the whole
   * grid it's showing. A merge would have to guess what a missing card meant — "removed" or "didn't
   * know yet" — and guessing wrong is how a clip silently vanishes from somebody's list.
   *
   * Returns the stored cards (sanitised, capped) so the caller can echo them back and the page can
   * adopt exactly what the server kept rather than what it meant to send.
   */
  function set(next) {
    cards = cap(Array.isArray(next) ? next : []);
    scheduleWrite();
    return cards;
  }

  /**
   * Applies a selection change without a full rewrite.
   *
   * Ticking a box is the most common write there is, and sending a thousand cards to change one
   * boolean would make the page's cheapest action its most expensive. `updates` is
   * `[{ link, selected }]`; a link that isn't in the grid is ignored rather than added — selection
   * is a property of a clip that's already on screen.
   *
   * Returns the cards, or null when the grid is empty and so has nothing to patch.
   */
  function patchSelection(updates) {
    if (cards.length === 0) return null;

    const byLink = new Map();
    for (const card of cards) if (card.link) byLink.set(card.link, card);

    for (const update of Array.isArray(updates) ? updates : []) {
      const card = update?.link ? byLink.get(update.link) : null;
      if (card) card.selected = update.selected !== false;
    }

    scheduleWrite();
    return cards;
  }

  /**
   * Lays `cards` over the grid, by link, without a full rewrite.
   *
   * This exists for the one write that can't afford the grid: the save a page makes as it's being
   * torn down. A browser will finish a request started from `pagehide` only if it's small, and a
   * five-thousand-card grid isn't small — so the page sends the handful of cards whose size or link
   * landed in the last few seconds instead.
   *
   * Upsert only, and deliberately so: a merge that could also delete would have to say what *wasn't*
   * in the patch, which is the whole grid again. Membership changes therefore go by `set`, and the
   * caller is expected to notice when it can't merge (see `sameMembership`).
   *
   * A card already in the grid keeps its slot; a new one joins the end, subject to the cap. A card
   * with no link can't be matched to anything, so it's skipped rather than appended.
   *
   * Returns the cards, or null when the grid is empty and so has nothing to merge into.
   */
  function mergeCards(incoming) {
    if (cards.length === 0) return null;

    const slotOf = new Map();
    cards.forEach((card, index) => {
      if (card.link) slotOf.set(card.link, index);
    });

    for (const raw of Array.isArray(incoming) ? incoming : []) {
      const clean = sanitizeCard(raw);
      if (!clean || !clean.link) continue;
      const slot = slotOf.get(clean.link);
      if (slot !== undefined) cards[slot] = clean;
      else if (cards.length < MAX_CARDS) {
        slotOf.set(clean.link, cards.length);
        cards.push(clean);
      }
    }

    scheduleWrite();
    return cards;
  }

  function clear() {
    const had = cards.length > 0;
    cards = [];
    scheduleWrite();
    return had;
  }

  return {
    get,
    set,
    patchSelection,
    mergeCards,
    clear,
    /** Writes the grid to disk now, bypassing the debounce. Called on shutdown. */
    flush: writeSync,
    /** Test hook: forget the grid without touching disk. */
    reset: () => {
      if (pending) {
        clearTimeout(pending);
        pending = null;
      }
      cards = [];
    },
  };
}

export const collectionStore = createCollectionStore({ file: COLLECTION_FILE });
