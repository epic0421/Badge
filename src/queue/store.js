// @ts-check

import { randomUUID } from "node:crypto";

import { clipIdFrom, clipKey, isUsableVideoUrl } from "../../shared/medal-links.js";
import { insertAt, reorderSlots as reorderIn } from "../../shared/grid-insert.js";
import { MAX_CARDS, isValidSize } from "../../shared/queue-limit.js";
import { fitCard, sanitizeCard, text, MAX_DATE_CHARS, MAX_FAILURE_CHARS, MAX_URL_CHARS } from "./cards.js";

/** @typedef {import("./cards.js").Card} Card */

export { MAX_CARDS };

/**
 * The store. Tests construct one directly; the server uses the singleton at the bottom of this file.
 */
export function createQueueStore() {
  /** The queue: the clips waiting to be downloaded, in the order they sit. */
  /** @type {Card[]} */
  let queue = [];

  /**
   * The clips this server has saved, oldest first.
   *
   * A clip arrives here the moment its file lands and leaves only when the user removes that row or
   * clears the record (`clearDone`). It's what makes re-fetching a profile cheap: a clip that's
   * already been written is known, so it isn't queued a second time.
   */
  /** @type {Card[]} */
  let done = [];

  /** Original cards behind the copies handed to a batch, for generation-safe outcome writes. */
  /** @type {WeakMap<Card, Card>} */
  const downloadSources = new WeakMap();

  /** The queue, or [] when nothing is waiting. */
  function get() {
    return queue;
  }

  /** The clips saved this session, oldest first. */
  function getDone() {
    return done;
  }

  /** Whether this exact card object is still in either list. */
  /** @param {Card | null | undefined} card */
  function hasCard(card) {
    return Boolean(card && (queue.includes(card) || done.includes(card)));
  }

  /** Apply a sanitized update without replacing the card object. */
  /** @param {Card} card @param {Record<string, any>} updates */
  function updateCard(card, updates) {
    const candidate = { ...card, ...updates };
    if (!fitCard(candidate)) return false;
    Object.assign(card, candidate);
    return true;
  }

  /**
   * The given cards keyed by clip *key*, which is the clip id when there is one and the path when
   * there isn't.
   *
   * Keyed this way rather than by whole link because the two ends spell a clip's page differently —
   * `/clips/abc`, `/games/x/clips/abc`, a locale prefix — and `clipKey` is the part they agree on, for
   * the same reason `markSaved` matches on the id. The path fallback is there for the odd link that
   * carries no clip id at all, which still has to dedup against itself.
   */
  /** @param {Card[]} cards */
  function byClipKey(cards) {
    /** @type {Map<string, Card>} */
    const found = new Map();
    for (const card of cards) {
      const key = clipKey(card.link);
      if (key && !found.has(key)) found.set(key, card);
    }
    return found;
  }

  /**
   * The same index, but keeping *every* card a key matches.
   *
   * `byClipKey`'s first-wins is right where a key names one thing (the queue, which dedupes on it) and
   * wrong where it names a clip that may legitimately be held twice — the doc on `markSaved` says a
   * clip can be on the queue and in the record at once, and a size belongs to the clip, not to one of
   * its rows.
   */
  /** @param {Card[]} cards */
  function everyByClipKey(cards) {
    /** @type {Map<string, Card[]>} */
    const found = new Map();
    for (const card of cards) {
      const key = clipKey(card.link);
      if (!key) continue;
      const list = found.get(key);
      if (list) list.push(card);
      else found.set(key, [card]);
    }
    return found;
  }

  /**
   * Adds sanitized clips to the queue, deduplicating by clip key. The done list is not a dedupe
   * target: a saved clip may be queued again as a fresh card while its record row remains.
   *
   * Fresh cards inherit only the record's URL/size/probe facts, never its save name or doneId.
   * Existing queue cards are left untouched so stale tabs cannot overwrite newer data.
   *
   * `at` controls start/end insertion. `after` is a server-only insertion hint; missing links fall
   * back to `at`. Returns the queue, added/dropped counts, and inserted cards.
   */
  /**
   * @param {unknown} incoming
   * @param {{ at?: "start" | "end", after?: string }} [options]
   */
  function addClips(incoming, { at = "end", after = "" } = {}) {
    const known = byClipKey(queue);
    /** @type {Map<string, Card>} */
    const recorded = new Map();
    for (const card of done) {
      const key = clipKey(card.link);
      if (key) recorded.set(key, card);
    }
    /** @type {Card[]} */
    const fresh = [];
    for (const raw of Array.isArray(incoming) ? incoming : []) {
      const clean = sanitizeCard(raw);
      if (!clean) continue;
      const key = clipKey(clean.link);
      if (key && known.has(key)) continue;
      const saved = key ? recorded.get(key) : null;
      if (saved) {
        if (!clean.url && saved.url) clean.url = saved.url;
        if (!clean.size && saved.size) clean.size = saved.size;
        clean.probed = clean.probed || saved.probed;
        if (!clean.url && saved.linkFailed) {
          clean.linkFailed = true;
          clean.linkFailedAt = saved.linkFailedAt;
        }
      }
      if (key) known.set(key, clean);
      fresh.push(clean);
    }
    if (!fresh.length) return { cards: queue, added: 0, dropped: 0, inserted: [] };

    let slots = Math.max(0, MAX_CARDS - queue.length - done.length);
    /** @type {Card[]} */
    const kept = [];
    for (const card of fresh) {
      if (slots > 0) {
        slots--;
        kept.push(card);
      }
    }
    const dropped = fresh.length - kept.length;
    if (!kept.length) return { cards: queue, added: 0, dropped, inserted: [] };

    queue = insertAt(queue, (/** @type {Card} */ card) => clipKey(card.link), kept, { at, after: clipKey(after) });
    return { cards: queue, added: kept.length, dropped, inserted: kept };
  }

  /**
   * Reorders only the named queue slots, preserving each card object and its in-flight fields.
   * Cards not named by `orderedKeys` retain their relative slot; the done list is untouched.
   * Returns the number of cards moved.
   */
  /**
   * @param {Set<string> | string[]} keys
   * @param {string[]} orderedKeys
   */
  function reorderSlots(keys, orderedKeys) {
    const { list, moved } = reorderIn(queue, (/** @type {Card} */ card) => clipKey(card.link), keys, orderedKeys);
    if (moved) queue = list;
    return moved;
  }

  /**
   * Removes queue cards by clip key and done rows by doneId. The lists use different handles because
   * a clip may be queued and recorded simultaneously; removing one does not remove the other.
   * Unknown links or ids are ignored.
   */
  /**
   * @param {unknown} links
   * @param {unknown} [doneIds]
   */
  function removeClips(links, doneIds = []) {
    const wanted = new Set((Array.isArray(links) ? links : []).map((/** @type {string} */ link) => clipKey(link)).filter(Boolean));
    const rows = new Set(/** @type {string[]} */ ((Array.isArray(doneIds) ? doneIds : []).filter((id) => typeof id === "string" && id)));
    if (!wanted.size && !rows.size) return { cards: queue, removed: 0 };

    const before = queue.length + done.length;
    if (wanted.size) queue = queue.filter((card) => !wanted.has(clipKey(card.link)));
    if (rows.size) done = done.filter((card) => !card.doneId || !rows.has(card.doneId));
    return { cards: queue, removed: before - queue.length - done.length };
  }

  /**
   * Ticks or unticks queued clips.
   *
   * Ticking a box is the most common write there is, and it only ever changes one boolean — so it gets
   * an operation that only ever changes one boolean.
   *
   * The queue only. A done clip isn't in the next download, so there's nothing for its tick to mean;
   * it gets its own "Download again" instead.
   *
   * `updates` is `[{ link, selected }]`; a link that isn't in the queue is ignored rather than added,
   * because selection is a property of a clip that's already there.
   */
  /** @param {unknown} updates */
  function setSelection(updates) {
    /** @type {Map<string, Card>} */
    const byKey = new Map();
    for (const card of queue) {
      const key = clipKey(card.link);
      if (key && !byKey.has(key)) byKey.set(key, card);
    }
    let changed = 0;
    for (const update of /** @type {{ link?: unknown, selected?: unknown }[]} */ (Array.isArray(updates) ? updates : [])) {
      const card = update?.link ? byKey.get(clipKey(update.link)) : null;
      if (!card) continue;
      const value = update.selected !== false;
      if (card.selected === value) continue;
      card.selected = value;
      changed++;
    }
    return { cards: queue, changed };
  }

  /**
   * Records the sizes the server has learned, by link.
   *
   * A size costs a CDN round trip, so it's worth storing the moment it's known — which is also what
   * lets a reload skip clips it's already sized. Like the tick, it touches only the two fields it's
   * named for, so a size report can't undo anything else about the clip.
   *
   * Both lists: a done clip's size is still a size the page draws, and a size the size job learned
   * about a clip that saved a moment ago must not be thrown away and re-probed.
   *
   * `updates` is `[{ link, size, probed }]`. `probed` false with size 0 means "still unknown", which is
   * not a thing worth writing; `probed` true with size 0 means "asked, and there's no answer", and that
   * is worth writing because it's what stops the summary's "still counting" sign coming back.
   */
  /** @param {unknown} updates @param {Card | null} [source] */
  function stampSizes(updates, source = null) {
    const list = /** @type {{ link?: unknown, size?: number, probed?: unknown }[]} */ (Array.isArray(updates) ? updates : []);
    if (!list.length) return { cards: queue, stamped: 0 };

    // A source-specific answer only concerns one card. Building an index for every such answer
    // would scan the whole store without changing the result.
    const byKey = source ? null : everyByClipKey([...queue, ...done]);
    const sourceCards = source ? (hasCard(source) ? [source] : []) : [];
    let stamped = 0;
    for (const update of list) {
      const cards = source
        ? sourceCards
        : update?.link && byKey
          ? byKey.get(clipKey(update.link))
          : null;
      if (!cards) continue;
      const claimed = update.size;
      const valid = isValidSize(claimed);
      const size = valid && claimed > 0 ? claimed : 0;
      const probed = update.probed === true && valid;
      if (!probed && !size) continue;
      for (const card of cards) {
        if (card.size === size && card.probed === probed) continue;
        card.size = size;
        card.probed = probed;
        stamped++;
      }
    }
    return { cards: queue, stamped };
  }

  /**
   * Moves a matching queue card to done by clip id, preserving server-driven saves even with no tabs
   * attached. Source-aware saves affect only their exact generation; done-list-only saves add a new
   * row without resurrecting removed cards. Returns the moved card or null.
   */
  /**
   * @param {string} link
   * @param {string} savedAs
   * @param {string} savedAt
   * @param {Card} [source] The copied card this batch started from
   */
  function markSaved(link, savedAs, savedAt, source) {
    const id = clipIdFrom(link);
    if (!id) return null;

    const original = source ? downloadSources.get(source) : null;
    const index = source
      ? (original ? queue.indexOf(original) : -1)
      : queue.findIndex((card) => clipIdFrom(card.link) === id);

    if (index >= 0 && (!source || clipIdFrom(queue[index].link) === id)) {
      const [card] = queue.splice(index, 1);
      card.savedAs = savedAs;
      card.savedAt = savedAt;
      clearFailure(card);
      card.doneId = randomUUID();
      done.push(card);
      return card;
    }

    // A done-list-only download is a new save too. Add a row for that file, but only from the
    // exact source card: a removed/replaced generation must not be resurrected by an old batch.
    if (source && original && done.includes(original)) {
      if (queue.length + done.length >= MAX_CARDS) {
        throw Object.assign(new Error("The queue and done list are full; clear some rows before downloading again."), { code: "QUEUE_FULL" });
      }
      const card = { ...original, savedAs, savedAt, doneId: randomUUID() };
      clearFailure(card);
      done.push(card);
      return card;
    }
    return null;
  }

  /**
   * Marks matching queued cards failed so retries and other tabs see the reason. Cards absent from
   * the queue are ignored; returns the number marked.
   */
  /**
   * @param {string} link
   * @param {string} message
   * @param {string} when
   * @param {Card} [source] The copied card this batch started from
   */
  function markFailed(link, message, when, source) {
    const id = clipIdFrom(link);
    if (!id) return 0;

    const original = source ? downloadSources.get(source) : null;
    let marked = 0;
    for (const card of queue) {
      if (clipIdFrom(card.link) !== id || (source && card !== original)) continue;
      if (!updateCard(card, {
        failed: true,
        failedAt: text(when, MAX_DATE_CHARS),
        failedMessage: text(message, MAX_FAILURE_CHARS),
      })) continue;
      marked++;
    }
    return marked;
  }

  /** Forgets a card's failure mark. A card that just saved clears its own; nothing else does. */
  /** @param {Card} card */
  function clearFailure(card) {
    if (!card.failed && !card.failedAt && !card.failedMessage) return false;
    card.failed = false;
    card.failedAt = "";
    card.failedMessage = "";
    return true;
  }

  /**
   * Cards matching a clip id, restricted to the exact source generation when supplied.
   * A replacement card with the same id must not receive an old lookup's answer.
   */
  /** @param {string} id @param {Card | null} [source] */
  function cardsForClip(id, source) {
    if (source) return hasCard(source) && clipIdFrom(source.link) === id ? [source] : [];
    return [...queue, ...done].filter((card) => clipIdFrom(card.link) === id);
  }

  /**
   * Stores a resolved URL without overwriting an existing one, and clears any refusal mark.
   * Source-aware lookups affect only their exact card generation; returns the number stamped.
   */
  /**
   * @param {string} link
   * @param {string} url
   * @param {Card | null} [source] The card generation this lookup started from
   */
  function stampUrl(link, url, source) {
    const id = clipIdFrom(link);
    if (!id || typeof url !== "string" || url.length > MAX_URL_CHARS || !isUsableVideoUrl(url)) return 0;

    let stamped = 0;
    for (const card of cardsForClip(id, source)) {
      if (card.url) continue;
      if (!updateCard(card, { url, linkFailed: false, linkFailedAt: "" })) continue;
      stamped++;
    }
    return stamped;
  }

  /**
   * Records a refusal and its timestamp so retry logic can distinguish a temporary failure from a
   * permanent one. Source-aware lookups affect only their exact card generation.
   */
  /**
   * @param {string} link
   * @param {string} when
   * @param {Card | null} [source] The card generation this lookup started from
   */
  function stampLinkFailed(link, when, source) {
    const id = clipIdFrom(link);
    if (!id) return 0;

    let stamped = 0;
    for (const card of cardsForClip(id, source)) {
      if (card.url) continue;
      if (!updateCard(card, { linkFailed: true, linkFailedAt: text(when, MAX_DATE_CHARS) })) continue;
      stamped++;
    }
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
   * A card that has a url is left alone: clearing a mark beside a real url would be writing a fact
   * that isn't true.
   */
  /** @param {unknown} links */
  function clearLinkFailed(links) {
    const wanted = new Set((Array.isArray(links) ? links : []).map((/** @type {string} */ link) => clipIdFrom(link)).filter(Boolean));
    if (!wanted.size) return 0;

    let cleared = 0;
    for (const card of [...queue, ...done]) {
      if (card.url || !card.linkFailed) continue;
      if (!wanted.has(clipIdFrom(card.link))) continue;
      card.linkFailed = false;
      card.linkFailedAt = "";
      cleared++;
    }
    return cleared;
  }

  /**
   * Returns copied `{ link, url }` targets that still need a size probe. Cards with a final size or
   * `probed` flag are skipped; `links` optionally narrows the result without exposing live cards.
   */
  /** @param {string[] | null} [links] */
  function sizeTargets(links = null) {
    const wanted = links === null ? null : new Set(links.map((/** @type {string} */ link) => clipKey(link)).filter(Boolean));
    if (wanted && !wanted.size) return [];

    /** @type {{ link: string, url: string }[]} */
    const found = [];
    for (const card of [...queue, ...done]) {
      if (!card.url || card.probed || card.size > 0) continue;
      if (wanted && !wanted.has(clipKey(card.link))) continue;
      found.push({ link: card.link, url: card.url });
    }
    return found;
  }

  /**
   * What the server already knows about each of `links`, as `clip id -> card`.
   *
   * The walk asks this before spending a clip page on a link: a card that already holds a url needs
   * nothing, and a card refused inside the wait isn't worth paying for yet. Answering from the queue
   * rather than from the caller's own list is what makes the rule hold for a tab that has never seen
   * the clip — a second tab, or this one after a reload.
   */
  /** @param {unknown} links */
  function linkStateById(links) {
    const wanted = new Set((Array.isArray(links) ? links : []).map((/** @type {string} */ link) => clipIdFrom(link)).filter(Boolean));
    /** @type {Map<string, { url: string, linkFailed: boolean, linkFailedAt: string, size: number, probed: boolean, source: Card }>} */
    const found = new Map();
    if (!wanted.size) return found;
    // A clip can be queued again beside its old record row. The fresh queue card must win here too,
    // or the walk would resolve and probe the record's stale URL instead of the one the user just added.
    for (const card of [...done, ...queue]) {
      const id = clipIdFrom(card.link);
      if (id && wanted.has(id)) {
        found.set(id, { url: card.url, linkFailed: card.linkFailed, linkFailedAt: card.linkFailedAt, size: card.size, probed: card.probed, source: card });
      }
    }
    return found;
  }

  /**
   * What the *queue* still owes, as `{ urls, sizes }`, for a caller that means to finish the grid.
   *
   * `sizeTargets` answers the narrower question for a size pass, and it walks the done list too. This
   * is for the add job's sweep, which is a different question: "of the clips the user is about to
   * download, which still need something bought for them?" A saved clip's size and url are already
   * final, so walking the record would spend CDN round trips on numbers the done list is already
   * showing.
   *
   * `urls` carries the refusal marks rather than leaving them out, so the caller can apply the
   * retry rule itself: the store doesn't know that a clip Medal refused this morning isn't worth
   * another clip page, and shouldn't have to.
   */
  function outstandingTargets() {
    /** @type {{ link: string, linkFailed: boolean, linkFailedAt: string, source: Card }[]} */
    const urls = [];
    /** @type {{ link: string, url: string, source: Card }[]} */
    const sizes = [];
    for (const card of queue) {
      if (card.url) {
        if (!card.probed && card.size === 0) sizes.push({ link: card.link, url: card.url, source: card });
        continue;
      }
      urls.push({ link: card.link, linkFailed: card.linkFailed, linkFailedAt: card.linkFailedAt, source: card });
    }
    return { urls, sizes };
  }

  /**
   * Whole copies of the cards for `links`, as `clip id -> card`.
   *
   * `linkStateById` answers the same question for the link walk, which only ever needs three fields
   * and is called once a batch; this is for a caller that means to *use* the card — the download job,
   * which needs the url and the metadata of a clip it's about to write.
   */
  /** @param {unknown} links */
  function cardsById(links) {
    const wanted = new Set((Array.isArray(links) ? links : []).map((/** @type {string} */ link) => clipIdFrom(link)).filter(Boolean));
    /** @type {Map<string, Card>} */
    const found = new Map();
    if (!wanted.size) return found;
    for (const card of [...queue, ...done]) {
      const id = clipIdFrom(card.link);
      if (id && wanted.has(id)) found.set(id, { ...card });
    }
    return found;
  }

  /**
   * Returns stored cards in requested order, with missing links reported separately. The queue copy
   * wins over a done-row copy. Every requested entry is answered so batch indices stay aligned;
   * direct callers may request duplicates, while the HTTP route rejects them.
   */
  /** @param {unknown} links */
  function downloadCards(links) {
    const asked = /** @type {unknown[]} */ (Array.isArray(links) ? links : []);
    if (!asked.length) return { cards: [], missing: [] };

    const wantKeys = new Set(asked.map((link) => (typeof link === "string" ? clipKey(link) : "")).filter(Boolean));
    /** @type {Map<string, Card>} */
    const found = new Map();
    for (const card of [...done, ...queue]) {
      const key = clipKey(card.link);
      if (key && wantKeys.has(key)) found.set(key, card);
    }

    /** @type {Card[]} */
    const cards = [];
    /** @type {unknown[]} */
    const missing = [];
    for (const link of asked) {
      const card = typeof link === "string" ? found.get(clipKey(link)) : undefined;
      if (card) {
        const copy = { ...card };
        downloadSources.set(copy, card);
        cards.push(copy);
      } else missing.push(link);
    }
    return { cards, missing };
  }

  /**
   * Empties the queue, and only the queue.
   *
   * The done list stays. It's a record of what this server actually wrote to disk, and pressing
   * "Clear queue" throws away work in progress, not the history of work that finished — so the record
   * outlives the list it came from, and "Download again" still works afterwards.
   *
   * The links-box draft is *not* touched either — it's the user's own typing, held elsewhere (see
   * ../routes/draft.js), and the button that empties it says "Clear text".
   */
  function clearQueue() {
    const had = queue.length > 0;
    queue = [];
    return had;
  }

  /**
   * Empties the done list.
   *
   * The other half of "Clear queue". A record that can only shrink one clip at a time is a record the
   * user can't get rid of, and because the card cap counts both lists, a session that saved thousands
   * of clips would quietly refuse every new add.
   *
   * Nothing on disk is touched. This is the store's memory of what was written, not the files.
   *
   * Returns `{ cleared }` in the shape the other operations answer with, so the route can say what
   * actually happened rather than what it was asked to do.
   */
  function clearDone() {
    const cleared = done.length > 0;
    done = [];
    return { cleared };
  }

  return {
    get,
    getDone,
    hasCard,
    addClips,
    reorderSlots,
    removeClips,
    setSelection,
    stampSizes,
    markSaved,
    markFailed,
    stampUrl,
    stampLinkFailed,
    clearLinkFailed,
    sizeTargets,
    outstandingTargets,
    linkStateById,
    cardsById,
    downloadCards,
    clearQueue,
    clearDone,
    /** Test hook: forget both lists. */
    reset: () => {
      queue = [];
      done = [];
    },
  };
}

export const queueStore = createQueueStore();
