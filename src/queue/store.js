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
   * Adds clips to the queue, skipping any already queued, at either end.
   *
   * This is the only way a clip enters the queue, and the dedupe is the point of it: two tabs pasting
   * the same link, a scrape that streams a clip it already streamed, a page that re-runs a fetch — all
   * of them arrive here, and none of them may produce a second tile for one clip.
   *
   * The done list is deliberately *not* part of the match. A saved clip is a clip the user has, not a
   * clip they can't ask for again — they may want a second copy, a different file-name template, or the
   * file back after deleting it. Asking for a saved clip puts a fresh card on the queue and leaves the
   * record's row exactly where it was, so the same clip can be on the queue and in the record at once,
   * and can save a second time and grow a second row. "Download again" is that same ask.
   *
   * The fresh card is *seeded* from the record's copy for the two facts that cost money to rediscover —
   * a video url a link walk paid a whole clip page for, and a size a CDN probe measured. It is not
   * seeded with the save's name or the row's handle: those belong to the record, and a queue card is
   * not a row.
   *
   * A clip that's already queued is *left alone*, not overwritten. That's what makes an add from a
   * stale tab harmless: a page that has never heard of a clip can't replace the stored card with its
   * own blank one, so it can't undo a link a job paid for. Anything the page might want to change about
   * a clip it didn't add has its own operation.
   *
   * `at` is "start" or "end" — a profile read and a paste both go above what's already showing (see
   * docs/usage.md: new clips land on top). A numeric index isn't accepted: it's a claim about a queue
   * this tab may not be looking at.
   *
   * `after` is a clip *link*, and it's the exception to that: the new cards go in immediately behind
   * that clip. It exists for the clip-lookup job, which adds a long paste a handful at a time as the
   * scrapes land and needs the second handful under the first. That's safe where a page-side index
   * isn't, because the caller is the server itself — the job knows exactly which card it put in last.
   * A link that isn't in the queue (the user removed it mid-job) falls back to `at`. It's deliberately
   * not part of the HTTP `add` operation, which stays two-valued.
   *
   * Returns `{ cards, added, dropped, inserted }`: the queue, how many clips joined it, how many valid
   * clips the cap refused, and the cards that actually joined. `dropped` is the one worth telling a
   * user about — a queue that quietly stops growing looks like the app is losing clips at random — and
   * `inserted` is for the server's own callers, which have to echo back what they stored.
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
   * Puts the queue cards named by `keys` back into the order `orderedKeys` gives them.
   *
   * A profile read streams its clips in as each page arrives, and a big profile is read from both
   * ends of Medal's feed and then game by game — so the live order is only roughly sorted while it
   * fills. The finished read reports the sorted list, and this is what makes the grid match it.
   *
   * Only the *slots* those cards occupy are refilled; the cards themselves are the same objects.
   * That's what lets a link or a size that landed mid-read, and whatever the user ticked, come along
   * with the card rather than being reset by the move.
   *
   * A card whose key isn't in `orderedKeys` keeps its slot's place in the run (rank 0), which is the
   * honest answer when the caller's list is shorter than the grid's.
   *
   * The done list is not touched. Its order is the order clips were written to disk, which is a fact
   * about the past rather than a layout.
   *
   * Returns how many cards actually moved, so a caller can tell a real reorder from a no-op.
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
   * Takes clips out of the queue (by link) and out of the record (by `doneId`).
   *
   * Removal is its own operation rather than a side effect of a write that omits clips: naming the
   * clips that left says "these are gone" in a few bytes, and can't accidentally delete what another
   * tab added in the meantime.
   *
   * The two lists are addressed by different handles, and that's deliberate now that a clip can be in
   * both at once. A queue tile is removed by *link* — a clip is only ever queued once, so its link names
   * the one tile. A record row is removed by its `doneId`, because the same clip can sit in the record
   * several times (it saved, was asked for again, and saved again), and "delete this row" has to mean
   * this row, not every row the clip has. The page sends whichever handle the row it's drawing carries.
   *
   * So removing a queue tile leaves any record rows the clip has untouched, and vice versa: they're
   * different facts about the clip — "it's waiting to download" and "it's already on disk" — and the
   * user deleting one has said nothing about the other.
   *
   * A link or id that isn't in its list is ignored — it may already have gone, from this tab or another.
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
    const byKey = everyByClipKey([...queue, ...done]);
    let stamped = 0;
    for (const update of /** @type {{ link?: unknown, size?: number, probed?: unknown }[]} */ (Array.isArray(updates) ? updates : [])) {
      const cards = source
        ? (queue.includes(source) || done.includes(source) ? [source] : [])
        : update?.link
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
   * Moves the card for one clip from the queue to the done list, by clip id.
   *
   * The save calls this itself, as each file lands, rather than waiting for a page to report it: a
   * batch runs on the server's clock, so it can finish with every tab closed, and a fact that only a
   * page could record would be lost exactly then. Matching is by clip id rather than by link because
   * the two ends spell a clip link differently — the page sends whatever it was given (`/clips/abc`,
   * `/games/x/clips/abc`) — and the id is the part both agree on.
   *
   * A clip that isn't in the queue is ignored unless the batch's exact source card is already in the
   * done list; a done-list-only download records the new file as another row without resurrecting a
   * removed or replaced generation.
   *
   * Returns the moved card, or null when nothing moved, so a caller can tell a hit from a miss.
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
    const index = queue.findIndex((card) => clipIdFrom(card.link) === id && (!source || card === original));

    if (index >= 0) {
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
   * Marks a queued clip as failed by the last batch, by clip id, and says what the failure said.
   *
   * A failed clip stays in the queue — "retry" is pressing Download again — so the *fact* has to live
   * on the card. Without it, a reload leaves the user staring at a clip that looks exactly like the
   * ones still waiting, and a second tab never learns anything happened.
   *
   * A clip that isn't in the queue is ignored, as everywhere else here.
   *
   * Returns the number of cards marked, so a caller can tell a hit from a miss.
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
   * Records the video url the server just resolved for one clip, by clip id.
   *
   * This is the link job's counterpart to `markSaved`: a disguised clip's url costs a whole clip page
   * to obtain, so a job that has paid for it writes it straight into the queue rather than waiting for
   * a page to report it — which is what lets the url survive the tab that started the job closing.
   * Only a card that doesn't already have a url is filled: a page that has since learned a fresher one
   * wins.
   *
   * A url also clears a standing refusal. "Medal wouldn't give me this" and "here it is" can't both be
   * true, and a card left holding `linkFailed` beside a real url would still read as permanently
   * unsavable while the user looks at it.
   *
   * Returns the number of cards stamped, so a caller can tell a hit from a miss.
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
    for (const card of [...queue, ...done]) {
      if (clipIdFrom(card.link) !== id || (source && card !== source)) continue;
      if (card.url) continue;
      if (!updateCard(card, { url, linkFailed: false, linkFailedAt: "" })) continue;
      stamped++;
    }
    return stamped;
  }

  /**
   * Records that Medal refused a clip's link, by clip id, together with the moment it was refused.
   *
   * The time is the point of the write. A refusal costs a whole clip page to rediscover, so it's
   * worth remembering — but it isn't always permanent, so remembering it *without* its age would turn
   * a temporary "no" into a permanent one. The walk and the page both read the pair back through
   * `linkIsChasable` in shared/link-retry.js, which is what decides whether a clip is owed a page yet.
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
    for (const card of [...queue, ...done]) {
      if (clipIdFrom(card.link) !== id || (source && card !== source)) continue;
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
   * The clips whose size is still owed, as `[{ link, url }]`.
   *
   * The size job asks this instead of being handed a list, so "go and find out how big everything is"
   * is a question the server can answer for a queue nobody is looking at — a tab that closes
   * mid-probe leaves the rest still owed, and the next tab (or none at all) can finish it.
   *
   * A clip counts as owed when it has a url to ask the CDN about and no final answer: a size already
   * on the card is an answer, and `probed` is the page's way of saying "settled, don't ask again" —
   * which is what stops a clip Medal won't link from being probed on every reload. Passing `links`
   * narrows the answer to those clips.
   *
   * Copies, never the cards: a caller that kept a live reference could write through it and bypass
   * everything else in this file that owns the two lists.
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
   * The stored cards for `links`, one per link, in the order asked for, for the download job to write.
   *
   * The page names a batch by link alone (see ../routes/download.js); the url, the size and the
   * fields a file's name is built from are all read back from the queue and record here. That's what lets the
   * page send a few hundred bytes instead of a copy of the grid, and what lets a batch be started by
   * a tab that never held the clips.
   *
   * The answer is total: `cards.length + missing.length === links.length`, in the caller's order, with
   * nothing dropped in silence. That matters because the batch numbers its clips by position and the
   * page matches a row to its byte count by that number — so a card quietly dropped here would shift
   * every clip after it onto the wrong row. A link that isn't text, and one neither list holds,
   * both come back in `missing` for the route to refuse.
   *
   * The HTTP route rejects duplicate clip keys before calling this helper. Direct callers still get
   * one copy per requested entry, so the writer can file a second copy under a `_2` name rather than
   * overwriting the first.
   *
   * The queue's copy wins over the record's for a clip in both: a clip asked for again after saving
   * has a fresh card in the queue, and that's the one being downloaded.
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
