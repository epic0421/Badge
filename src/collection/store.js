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
//
// The grid is changed by *operations* — add these clips, remove those, tick these, record these
// sizes — and never by a page handing over a whole grid. That's what lets any tab write at any time:
// an operation only ever touches the fields it's named for, so a tab whose view is a minute out of
// date can't undo a "Downloaded" mark or a link a job paid for by writing its own blank card over
// the stored one. A whole-grid write would have to be merged to be safe, and a merge has to guess
// whether a card it didn't receive means "removed" or "hasn't heard yet" — which is exactly the guess
// that used to need a pile of carry-across rules to get wrong safely.

import fs from "node:fs";
import path from "node:path";

import { DATA_DIR } from "../config.js";
import { createLogger } from "../log.js";
import { clipIdFrom, clipKey } from "../../shared/medal-links.js";
import { insertAt } from "../../shared/grid-insert.js";
import { MAX_CARDS } from "../../shared/collection-limit.js";
import { sanitizeCard } from "./cards.js";

const log = createLogger("collection");

// The cap lives in shared/ so the page that explains a dropped tail can quote the same number the
// server enforces. Re-exported here for importers that already read it off the store.
export { MAX_CARDS };

/** Where the singleton persists. The Compose files bind-mount this folder read-write. */
export const COLLECTION_FILE = path.join(DATA_DIR, "collection.json");

/** How many unreadable collection files to keep. See `preserveUnreadable`. */
const MAX_CORRUPT_BACKUPS = 3;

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
   *
   * Only the newest few rescues are kept. A grid that goes unreadable once (a disk that filled, a
   * container killed mid-write) and then keeps starting empty produces one sibling per restart forever
   * — and each is a full serialisation of a grid nobody can read, in the folder the user bind-mounted
   * for their clips. The newest is the one worth looking at, so older ones go.
   */
  function preserveUnreadable(reason) {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const aside = `${file}.corrupt-${process.pid}-${stamp}`;
    try {
      fs.renameSync(file, aside);
      log.warn("collection file was unreadable, moved aside", { file, aside, reason });
      pruneUnreadable();
    } catch (error) {
      log.warn("could not move the unreadable collection file aside", { file, reason, error });
    }
  }

  /**
   * Deletes all but the newest `MAX_CORRUPT_BACKUPS` rescued files.
   *
   * Sorted by name rather than by mtime: the name carries the timestamp the rename used, so the sort
   * is the same order the rescues happened in and doesn't depend on the filesystem keeping a
   * modification time we could trust.
   */
  function pruneUnreadable() {
    try {
      const siblings = fs
        .readdirSync(path.dirname(file))
        .filter((name) => name.startsWith(`${path.basename(file)}.corrupt-`))
        .sort();
      const stale = siblings.slice(0, Math.max(0, siblings.length - MAX_CORRUPT_BACKUPS));
      for (const name of stale) {
        fs.rmSync(path.join(path.dirname(file), name), { force: true });
      }
      if (stale.length) {
        log.info("pruned old collection backups", { file, pruned: stale.length, kept: siblings.length - stale.length });
      }
    } catch (error) {
      // Housekeeping only. A folder we can't list is not a reason to lose the rescue we just made.
      log.warn("could not prune the unreadable collection backups", { file, error });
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
   * The grid keyed by clip *key*, which is the clip id when there is one and the path when there isn't.
   *
   * Keyed this way rather than by whole link because the two ends spell a clip's page differently —
   * `/clips/abc`, `/games/x/clips/abc`, a locale prefix — and `clipKey` is the part they agree on, for
   * the same reason `stampSaved` matches on the id. The path fallback is there for the odd link that
   * carries no clip id at all, which still has to dedup against itself.
   */
  function byClipKey() {
    const found = new Map();
    for (const card of cards) {
      const key = clipKey(card.link);
      if (key && !found.has(key)) found.set(key, card);
    }
    return found;
  }

  /**
   * Adds clips, skipping any the grid already holds, at either end.
   *
   * This is the only way a clip enters the grid, and the dedupe is the point of it: two tabs pasting
   * the same link, a scrape that streams a clip it already streamed, a page that re-runs a fetch — all
   * of them arrive here, and none of them may produce a second tile for one clip.
   *
   * A clip that's already there is *left alone*, not overwritten. That's what makes an add from a
   * stale tab harmless: a page that has never heard of a clip can name it all it likes and can't
   * replace the stored card with its own blank one, so it can't undo a "Downloaded" mark or a link a
   * job paid for. Anything the page might want to change about a clip it didn't add has its own
   * operation, and each of those only ever touches the fields it's named for.
   *
   * `at` is "start" or "end" — a profile read and a paste both go above what's already showing (see
   * docs/usage.md: new clips land on top), and "end" is for a caller that wants them below. The page
   * used to send a numeric index; nothing it does actually needs one, and an index is a claim about a
   * grid this tab may not be looking at.
   *
   * `after` is a clip *link*, and it's the exception that proves the rule above: the new cards go in
   * immediately behind that clip. It exists for the clip-lookup job, which adds a long paste to the
   * grid a handful at a time as the scrapes land and needs the second handful to sit under the first
   * rather than above it. That's safe in a way a page-side index isn't, because the caller is the
   * server itself — the job knows exactly which card it put in last, and nobody else's view of the
   * grid enters into it. A link that isn't on the grid (the user removed it mid-job) falls back to
   * `at`. It's deliberately not part of the HTTP `add` operation, which stays two-valued.
   *
   * Returns `{ cards, added, dropped, inserted }`: the stored grid, how many clips joined it, how many
   * valid clips the cap refused, and the cards that actually joined. The last is the one worth telling
   * a user about — a collection that quietly stops growing looks like the app is losing clips at
   * random — and `inserted` is for the server's own callers: a job that adds a paste a handful at a
   * time has to echo back what it stored, and the grid it was handed is no use for that.
   */
  function addClips(incoming, { at = "end", after = "" } = {}) {
    const known = byClipKey();
    const fresh = [];
    for (const raw of Array.isArray(incoming) ? incoming : []) {
      const clean = sanitizeCard(raw);
      if (!clean) continue;
      const key = clipKey(clean.link);
      // A card with nothing to identify it can't be matched against anything, so it can only be new.
      if (key && known.has(key)) continue;
      if (key) known.set(key, clean);
      fresh.push(clean);
    }
    if (!fresh.length) return { cards, added: 0, dropped: 0, inserted: [] };

    const room = Math.max(0, MAX_CARDS - cards.length);
    const kept = fresh.slice(0, room);
    const dropped = fresh.length - kept.length;
    if (!kept.length) return { cards, added: 0, dropped, inserted: [] };

    // The same rule the page applies to its own copy of the grid, so a paste that arrives in runs
    // lands in the same order in both places. See shared/grid-insert.js.
    cards = insertAt(cards, (card) => clipKey(card.link), kept, { at, after: clipKey(after) });
    scheduleWrite();
    return { cards, added: kept.length, dropped, inserted: kept };
  }

  /**
   * Takes clips out of the grid, by link.
   *
   * Removal is its own operation rather than a side effect of a write that omits them, which is the
   * whole reason the grid used to need a whole-grid write: a page had to say "these are all the clips"
   * for a clip to be able to disappear. Naming the clips that left says the same thing in a few bytes,
   * and it can't accidentally delete what another tab added in the meantime.
   *
   * A link that isn't on the grid is ignored — it may already have gone, from this tab or another.
   */
  function removeClips(links) {
    const wanted = new Set((Array.isArray(links) ? links : []).map((link) => clipKey(link)).filter(Boolean));
    if (!wanted.size) return { cards, removed: 0 };

    const before = cards.length;
    cards = cards.filter((card) => !wanted.has(clipKey(card.link)));
    const removed = before - cards.length;

    if (removed) scheduleWrite();
    return { cards, removed };
  }

  /**
   * Ticks or unticks clips.
   *
   * Ticking a box is the most common write there is, and it only ever changes one boolean — so it gets
   * an operation that only ever changes one boolean. A tick can't disturb a mark or a link because it
   * never looks at them.
   *
   * `updates` is `[{ link, selected }]`; a link that isn't on the grid is ignored rather than added,
   * because selection is a property of a clip that's already there.
   */
  function setSelection(updates) {
    const byKey = byClipKey();
    let changed = 0;
    for (const update of Array.isArray(updates) ? updates : []) {
      const card = update?.link ? byKey.get(clipKey(update.link)) : null;
      if (!card) continue;
      const value = update.selected !== false;
      if (card.selected === value) continue;
      card.selected = value;
      changed++;
    }

    if (changed) scheduleWrite();
    return { cards, changed };
  }

  /**
   * Records the sizes the page has learned, by link.
   *
   * A size costs a CDN round trip, so it's worth storing the moment it's known — which is also what
   * lets a reload skip clips it's already sized. Like the tick, it touches only the two fields it's
   * named for, so a page reporting sizes can't undo anything else about the clip.
   *
   * `updates` is `[{ link, size, probed }]`. `probed` false with size 0 means "still unknown", which is
   * not a thing worth writing; `probed` true with size 0 means "asked, and there's no answer", and that
   * is worth writing because it's what stops the summary's "still counting" sign coming back.
   */
  function stampSizes(updates) {
    const byKey = byClipKey();
    let stamped = 0;
    for (const update of Array.isArray(updates) ? updates : []) {
      const card = update?.link ? byKey.get(clipKey(update.link)) : null;
      if (!card) continue;
      const size = Number.isFinite(update.size) && update.size > 0 ? Math.floor(update.size) : 0;
      const probed = update.probed === true;
      if (!probed && !size) continue;
      if (card.size === size && card.probed === probed) continue;
      card.size = size;
      card.probed = probed;
      stamped++;
    }

    if (stamped) scheduleWrite();
    return { cards, stamped };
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
   * The clips on the grid whose size is still owed, as `[{ link, url }]`.
   *
   * The size job asks this instead of being handed a list, so "go and find out how big everything is"
   * is a question the server can answer for a grid nobody is looking at — a tab that closes mid-probe
   * leaves the rest of the grid still owed, and the next tab (or none at all) can finish it.
   *
   * A clip counts as owed when it has a url to ask the CDN about and no final answer: a size already
   * on the card is an answer, and `probed` is the page's way of saying "settled, don't ask again" —
   * which is what stops a clip Medal won't link from being probed on every reload. Passing `links`
   * narrows the answer to those clips, which is how the page asks about one clip whose link just
   * landed.
   *
   * Copies, never the cards: a caller that kept a live reference could write through it and bypass
   * everything else in this file that keeps the grid and the disk in step.
   */
  function sizeTargets(links = null) {
    const wanted = links === null ? null : new Set((Array.isArray(links) ? links : []).map((link) => clipKey(link)).filter(Boolean));
    if (links !== null && !wanted.size) return [];

    const found = [];
    for (const card of cards) {
      if (!card.url || card.probed) continue;
      if (wanted && !wanted.has(clipKey(card.link))) continue;
      found.push({ link: card.link, url: card.url });
    }
    return found;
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

  /**
   * Whole copies of the cards for `links`, as `clip id -> card`.
   *
   * `linkStateById` answers the same question for the link walk, which only ever needs three fields
   * and is called once a batch; this is for a caller that means to *use* the card. The retry
   * derivation hands the stored card back to the page, so a retry carries whatever url the walk has
   * earned since and lands on the tile the user is looking at.
   */
  function cardsById(links) {
    const wanted = new Set((Array.isArray(links) ? links : []).map((link) => clipIdFrom(link)).filter(Boolean));
    const found = new Map();
    if (!wanted.size) return found;
    for (const card of cards) {
      const id = clipIdFrom(card.link);
      // A copy, as everywhere else here: a caller that kept the card itself could write through it.
      if (id && wanted.has(id)) found.set(id, { ...card });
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
    addClips,
    removeClips,
    setSelection,
    stampSizes,
    stampSaved,
    stampUrl,
    stampLinkFailed,
    clearLinkFailed,
    sizeTargets,
    linkStateById,
    cardsById,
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
