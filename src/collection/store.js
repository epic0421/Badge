// The collection store: the grid, held on the server, one per instance.
//
// Holding the grid here rather than in the page makes the page a renderer of server state:
// `GET /collection` answers "what's on screen", and a tab that opens, reloads, or was never there at
// all gets the same answer. That matters because a save carries its own clip list — the server needs
// to know it anyway, so it might as well be the place a clip list can't be lost.
//
// There is exactly one grid. Keying it per browser would buy one thing — Chrome and Firefox on the
// same machine wouldn't share a list — at the cost of an identity cookie, a per-client cap, an idle
// sweep, and a set of tests whose only job is to prove one browser can't see another's grid. The app
// has no login and binds to loopback by default, so "whoever can reach the port" is already the
// reach; a second browser on the same machine is the same person.
//
// What's stored is deliberately the *display* state (title, thumbnail, size, whether it's ticked)
// and not the *work* state. Sizes and links are expensive to obtain, so they're worth keeping; a
// running scrape or save is a job with its own store and its own rules, and this module knows
// nothing about either.

import fs from "node:fs";
import path from "node:path";

import { DATA_DIR } from "../config.js";
import { createLogger } from "../log.js";
import { clipIdFrom } from "../../shared/medal-links.js";
import { MAX_CARDS } from "../../shared/collection-limit.js";
import { sanitizeCard } from "./cards.js";

const log = createLogger("collection");

// The cap lives in shared/ so the page that explains a dropped tail can quote the same number the
// server enforces. Re-exported here for importers that already read it off the store.
export { MAX_CARDS };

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
      // A half-written or truncated file (a crash mid-write, a disk that filled) is the one case
      // where the file holds a grid we simply can't read. Starting empty is right, but the first
      // write would then overwrite it and destroy that data — so move it aside first, both to keep
      // it for a human to look at and to make clear the grid didn't just vanish.
      preserveUnreadable("not valid JSON");
      return;
    }
    // Valid JSON but the wrong shape (an object, say) isn't a grid we wrote, but it *was* readable —
    // only an unparseable file is treated as data worth rescuing. Start empty and let the next write
    // replace it.
    cards = cap(Array.isArray(parsed) ? parsed : []).cards;
  }

  /**
   * Moves an unreadable collection file to a timestamped sibling, so the next write doesn't clobber
   * data we couldn't read. If the move itself fails (permissions, a vanished file), that's logged and
   * we still start empty — the grid is a convenience, and a failed rescue must not stop the server.
   */
  function preserveUnreadable(reason) {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const aside = `${file}.corrupt-${process.pid}-${stamp}`;
    try {
      fs.renameSync(file, aside);
      log.warn("collection file was unreadable, moved aside", { file, aside, reason });
    } catch (error) {
      log.warn("could not move the unreadable collection file aside", { file, reason, error });
    }
  }

  /**
   * Sanitises and caps a list the way every write must.
   *
   * Returns the kept cards and how many *valid* cards the cap cut off the end. A card that failed
   * sanitisation isn't counted as dropped — it was never a clip — so `dropped` is specifically "clips
   * you had that didn't fit", which is the only kind worth telling a user about.
   */
  function cap(input) {
    const stored = [];
    let dropped = 0;
    for (const card of input) {
      const clean = sanitizeCard(card);
      if (!clean) continue;
      if (stored.length >= MAX_CARDS) {
        dropped++;
        continue;
      }
      stored.push(clean);
    }
    return { cards: stored, dropped };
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
   * The download marks the grid currently holds, as `clip id -> { savedAs, savedAt }`.
   *
   * A mark is the one field a page can be *behind* on: the server writes it itself as a save lands
   * (`stampSaved`), so a tab that started before the save finished — and hasn't re-read since —
   * still holds the clip without the mark. When that tab next pushes its whole grid, the mark must
   * not be erased by a card that simply never learned about it. Matching is by clip id, the same
   * key `stampSaved` uses, so the two spellings of a clip link agree.
   */
  function marksById() {
    const marks = new Map();
    for (const card of cards) {
      if (!card.savedAs) continue;
      const id = clipIdFrom(card.link);
      if (id) marks.set(id, { savedAs: card.savedAs, savedAt: card.savedAt });
    }
    return marks;
  }

  /**
   * The video urls the grid currently holds, as `clip id -> url`.
   *
   * A url is the other field the server can write itself: a link job resolves a disguised clip's
   * url and stamps it (`stampUrl`), so a tab that closed before the job reached that clip — and a
   * tab that never learned about it — must not erase it by pushing a card that simply has no url
   * yet. A blank url never means "this clip should have none"; it means "this writer doesn't know
   * it yet", so carrying the stored one across is always the right merge. Matched by clip id for
   * the same reason `marksById` is: the two ends spell a clip link differently.
   */
  function urlsById() {
    const urls = new Map();
    for (const card of cards) {
      if (!card.url) continue;
      const id = clipIdFrom(card.link);
      if (id) urls.set(id, card.url);
    }
    return urls;
  }

  /**
   * Replaces the grid wholesale.
   *
   * Wholesale rather than merged, because the page is the only writer and it always sends the whole
   * grid it's showing. A merge would have to guess what a missing card meant — "removed" or "didn't
   * know yet" — and guessing wrong is how a clip silently vanishes from somebody's list.
   *
   * The one thing carried across is a download mark the incoming card doesn't have (see `marksById`):
   * a stale tab's write must not un-download a clip the server already recorded as saved.
   *
   * Returns `{ cards, dropped }`: the stored cards (sanitised, capped) so the caller can echo them
   * back and the page can adopt exactly what the server kept rather than what it meant to send, and
   * the count of valid clips the cap cut off — which the page should tell the user about, because
   * silently losing the tail of a big list is exactly the thing that looks like a bug.
   */
  function set(next) {
    const marks = marksById();
    const urls = urlsById();
    const capped = cap(Array.isArray(next) ? next : []);
    cards = capped.cards;
    if (marks.size) {
      for (const card of cards) {
        if (card.savedAs) continue;
        const mark = marks.get(clipIdFrom(card.link));
        if (mark) Object.assign(card, mark);
      }
    }
    // A url the incoming card doesn't have is carried across, exactly as a download mark is: a
    // link job may have stamped one the pushing tab never learned about, and a blank url is
    // "doesn't know yet", never "should be empty".
    if (urls.size) {
      for (const card of cards) {
        if (card.url) continue;
        const url = urls.get(clipIdFrom(card.link));
        if (url) card.url = url;
      }
    }
    scheduleWrite();
    return { cards, dropped: capped.dropped };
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
   * with no link can't be matched to anything, so it's skipped rather than appended. A download mark
   * the incoming card doesn't carry is kept from the grid, exactly as in `set` — a patch built from a
   * stale tab must not un-download a clip the server already recorded.
   *
   * Returns the cards, or null when the grid is empty and so has nothing to merge into.
   */
  function mergeCards(incoming) {
    if (cards.length === 0) return null;

    const marks = marksById();
    const urls = urlsById();
    const slotOf = new Map();
    cards.forEach((card, index) => {
      if (card.link) slotOf.set(card.link, index);
    });

    for (const raw of Array.isArray(incoming) ? incoming : []) {
      const clean = sanitizeCard(raw);
      if (!clean || !clean.link) continue;
      if (!clean.savedAs) {
        const mark = marks.get(clipIdFrom(clean.link));
        if (mark) Object.assign(clean, mark);
      }
      // A url the patch doesn't carry is kept from the grid, exactly as a download mark is: a link
      // job may have stamped one this patch's tab never learned about, and a blank url is
      // "doesn't know yet", never "should be empty".
      if (!clean.url) {
        const url = urls.get(clipIdFrom(clean.link));
        if (url) clean.url = url;
      }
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

  /**
   * Marks the card for one clip as saved, by clip id.
   *
   * The save writes this itself, as each file lands, rather than waiting for a page to report it:
   * a batch runs on the server's clock, so it can finish with every tab closed, and a mark that
   * only a page could make would be lost exactly then. Matching is by clip id rather than by link
   * because the two ends spell a clip link differently — the page sends whatever it was given
   * (`/clips/abc`, `/games/x/clips/abc`) — and the id is the part both agree on.
   *
   * A clip that isn't on the grid is ignored: the grid is what the user is looking at, and a save
   * can name a clip that was removed from it while the batch ran.
   *
   * Returns the number of cards stamped, so a caller can tell a hit from a miss.
   */
  function stampSaved(link, savedAs, savedAt) {
    const id = clipIdFrom(link);
    if (!id) return 0;

    let stamped = 0;
    for (const card of cards) {
      if (clipIdFrom(card.link) !== id) continue;
      card.savedAs = savedAs;
      card.savedAt = savedAt;
      stamped++;
    }

    if (stamped) scheduleWrite();
    return stamped;
  }

  /**
   * Records the video url the server just resolved for one clip, by clip id.
   *
   * This is the link job's counterpart to `stampSaved`: a disguised clip's url costs a whole clip
   * page to obtain, so a job that has paid for it writes it straight into the grid rather than
   * waiting for a page to report it — which is what lets the url survive the tab that started the
   * job closing. Only a card that doesn't already have a url is filled: a page that has since
   * learned a fresher one wins.
   *
   * A url also clears a standing refusal. "Medal wouldn't give me this" and "here it is" can't both
   * be true, and a card left holding `linkFailed` beside a real url would still read as permanently
   * unsavable when a finished batch is partitioned for retry.
   *
   * A clip that isn't on the grid is ignored, exactly as in `stampSaved`.
   *
   * Returns the number of cards stamped, so a caller can tell a hit from a miss.
   */
  function stampUrl(link, url) {
    const id = clipIdFrom(link);
    if (!id || !url) return 0;

    let stamped = 0;
    for (const card of cards) {
      if (clipIdFrom(card.link) !== id) continue;
      if (card.url) continue;
      card.url = url;
      card.linkFailed = false;
      card.linkFailedAt = "";
      stamped++;
    }

    if (stamped) scheduleWrite();
    return stamped;
  }

  /**
   * Records that Medal refused a clip's link, by clip id, together with the moment it was refused.
   *
   * The time is the point of the write. A refusal costs a whole clip page to rediscover, so it's
   * worth remembering — but it isn't always permanent, so remembering it *without* its age would turn
   * a temporary "no" into a permanent one. The walk and the page both read the pair back through
   * `linkIsChasable` in shared/link-retry.js, which is what decides whether a clip is owed a page yet.
   *
   * A clip that isn't on the grid is ignored, as everywhere else here: a refusal about a clip the
   * user has already removed is nobody's business to re-add.
   */
  function stampLinkFailed(link, when) {
    const id = clipIdFrom(link);
    if (!id) return 0;

    let stamped = 0;
    for (const card of cards) {
      if (clipIdFrom(card.link) !== id) continue;
      // A card that has a url was never refused; a refusal arriving after one is a stale answer from
      // a walk that started before the url landed.
      if (card.url) continue;
      card.linkFailed = true;
      card.linkFailedAt = when;
      stamped++;
    }

    if (stamped) scheduleWrite();
    return stamped;
  }

  /**
   * Forgets that Medal refused each of `links`, so they're owed a lookup again.
   *
   * The counterpart to `stampLinkFailed`, and the only way a refusal is cleared before its wait has
   * run out. It exists because "Medal wouldn't give me this one" is sometimes wrong *for a while*
   * rather than forever — a re-encode, a lifted rate limit — and a user who knows better shouldn't
   * have to wait out the day (see shared/link-retry.js).
   *
   * A card that has a url is left alone: it was never refused, and clearing a mark beside a real url
   * would be writing a fact that isn't true.
   */
  function clearLinkFailed(links) {
    const wanted = new Set((Array.isArray(links) ? links : []).map((link) => clipIdFrom(link)).filter(Boolean));
    if (!wanted.size) return 0;

    let cleared = 0;
    for (const card of cards) {
      if (card.url || !card.linkFailed) continue;
      if (!wanted.has(clipIdFrom(card.link))) continue;
      card.linkFailed = false;
      card.linkFailedAt = "";
      cleared++;
    }

    if (cleared) scheduleWrite();
    return cleared;
  }

  /**
   * What the grid already knows about each of `links`, as `clip id -> card`.
   *
   * The walk asks this before spending a clip page on a link: a card that already holds a url needs
   * nothing, and a card refused inside the wait isn't worth paying for yet. Answering from the grid
   * rather than from the caller's own list is what makes the rule hold for a tab that has never seen
   * the clip — a second tab, or this one after a reload.
   */
  function linkStateById(links) {
    const wanted = new Set((Array.isArray(links) ? links : []).map((link) => clipIdFrom(link)).filter(Boolean));
    const found = new Map();
    if (!wanted.size) return found;
    for (const card of cards) {
      const id = clipIdFrom(card.link);
      // A copy, not the card itself: a caller that kept a live reference could write through it and
      // bypass everything else in this file that keeps the grid and the disk in step.
      if (id && wanted.has(id)) found.set(id, { url: card.url, linkFailed: card.linkFailed, linkFailedAt: card.linkFailedAt });
    }
    return found;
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
    stampSaved,
    stampUrl,
    stampLinkFailed,
    clearLinkFailed,
    linkStateById,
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
