// The collection store: the grid, held on the server, one per browser.
//
// The page used to keep its clip list in web storage and copy it between tabs, which meant the
// browser was the source of truth for something the server had to be told about anyway — a save
// carries its own clip list, and a tab that joined mid-batch needed it. Holding the collection here
// instead makes the page a renderer of server state: `GET /collection` answers "what's on screen",
// and a tab that opens, reloads, or was never there at all gets the same answer.
//
// It is keyed by the cookie in ./identity.js, so "the collection" means "this browser's
// collection" — shared by every tab and window of one browser, invisible to another. That's the
// reach the feature wants: a second tab mirrors the first, and a second person on the same machine
// doesn't inherit their clip list.
//
// What's stored is deliberately the *display* state (title, thumbnail, size, whether it's ticked)
// and not the *work* state. Sizes and links are expensive to obtain, so they're worth keeping; a
// running scrape or save is a job with its own store and its own rules, and this module knows
// nothing about either.

import { sanitizeCard } from "./cards.js";

// A profile can be a thousand clips, and each card is a few hundred bytes once truncated, so the
// cap is generous. It exists because the body limit alone doesn't bound the *total*: a scripted
// client could keep appending. Past the cap, the oldest entries are dropped rather than the whole
// write refused — losing the tail of a list beats losing the list.
export const MAX_CARDS = 5_000;

// One browser is one entry, so this only counts distinct browsers. Eight is far past what a person
// running a personal server has open, and it's what stops a scripted client growing the store
// without bound.
export const MAX_CLIENTS = 8;

// A collection nobody has read or written in a week is dead: the cookie that names it is a session
// cookie, so a browser that comes back that stale has a new id and a new entry anyway. This only
// reaps entries whose browser vanished without closing cleanly.
const IDLE_TTL_MS = 7 * 24 * 60 * 60_000;

/**
 * The store. Every method takes the client id from ./identity.js; none of them mint one, so the
 * route stays the only place that decides when a browser is new.
 */
export function createCollectionStore() {
  /** client id -> { cards, updatedAt }. Insertion order is the eviction order. */
  const collections = new Map();

  /**
   * The cards for `id`, or null when there's nothing stored.
   *
   * Reading counts as touching: a browser that only ever *reads* (a tab left open, another tab
   * doing the writing) must not have its collection reaped out from under it.
   */
  function get(id) {
    const entry = collections.get(id);
    if (!entry) return null;
    entry.updatedAt = Date.now();
    return entry.cards;
  }

  function has(id) {
    return collections.has(id);
  }

  /**
   * Replaces `id`'s collection wholesale.
   *
   * Wholesale rather than merged, because the page is the only writer for its own browser and it
   * always sends the whole grid it's showing. A merge would have to guess what a missing card
   * meant — "removed" or "didn't know yet" — and guessing wrong is how a clip silently vanishes
   * from somebody's list.
   *
   * Returns the stored cards (sanitised, capped) so the caller can echo them back and the page can
   * adopt exactly what the server kept rather than what it meant to send.
   */
  function set(id, cards) {
    sweep();
    const stored = [];
    for (const card of Array.isArray(cards) ? cards : []) {
      if (stored.length >= MAX_CARDS) break;
      const clean = sanitizeCard(card);
      if (clean) stored.push(clean);
    }

    // Re-insert so the Map's order tracks "most recently written", which is what `evict` reads.
    collections.delete(id);
    collections.set(id, { cards: stored, updatedAt: Date.now() });
    evict();
    return stored;
  }

  /**
   * Applies a selection change without a full rewrite.
   *
   * Ticking a box is the most common write there is, and sending a thousand cards to change one
   * boolean would make the page's cheapest action its most expensive. `updates` is
   * `[{ link, selected }]`; a link that isn't in the collection is ignored rather than added —
   * selection is a property of a clip that's already on screen.
   *
   * Returns the cards, or null when this browser has no collection to patch.
   */
  function patchSelection(id, updates) {
    const entry = collections.get(id);
    if (!entry) return null;

    const byLink = new Map();
    for (const card of entry.cards) if (card.link) byLink.set(card.link, card);

    for (const update of Array.isArray(updates) ? updates : []) {
      const card = update?.link ? byLink.get(update.link) : null;
      if (card) card.selected = update.selected !== false;
    }

    entry.updatedAt = Date.now();
    return entry.cards;
  }

  /**
   * Lays `cards` over the stored grid, by link, without a full rewrite.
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
   * Returns the cards, or null when this browser has no collection to patch.
   */
  function mergeCards(id, cards) {
    const entry = collections.get(id);
    if (!entry) return null;

    const slotOf = new Map();
    entry.cards.forEach((card, index) => {
      if (card.link) slotOf.set(card.link, index);
    });

    for (const raw of Array.isArray(cards) ? cards : []) {
      const clean = sanitizeCard(raw);
      if (!clean || !clean.link) continue;
      const slot = slotOf.get(clean.link);
      if (slot !== undefined) entry.cards[slot] = clean;
      else if (entry.cards.length < MAX_CARDS) {
        slotOf.set(clean.link, entry.cards.length);
        entry.cards.push(clean);
      }
    }

    entry.updatedAt = Date.now();
    return entry.cards;
  }

  function clear(id) {
    return collections.delete(id);
  }

  /** Drops entries that have gone stale, so a long-lived server doesn't accumulate browsers. */
  function sweep() {
    const cutoff = Date.now() - IDLE_TTL_MS;
    for (const [id, entry] of collections) if (entry.updatedAt < cutoff) collections.delete(id);
  }

  /**
   * Makes room for the write that just happened by dropping the least recently written collection.
   *
   * The newest entry is always the one that was just written, so it can never be the one dropped —
   * the client that filled the store is evicting its own predecessors, which is the right way round.
   */
  function evict() {
    if (collections.size <= MAX_CLIENTS) return;
    for (const id of collections.keys()) {
      collections.delete(id);
      if (collections.size <= MAX_CLIENTS) return;
    }
  }

  return {
    get,
    has,
    set,
    patchSelection,
    mergeCards,
    clear,
    /** How many browsers have a collection. For tests and for the cap. */
    clientCount: () => collections.size,
    /** Test hook: forget everything. */
    reset: () => collections.clear(),
  };
}

export const collectionStore = createCollectionStore();
