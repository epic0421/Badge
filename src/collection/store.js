// The collection store: the download queue, held on the server, one per instance.
//
// Holding the queue here rather than in the page makes the page a renderer of server state:
// `GET /collection` answers "what's on screen", and a tab that opens, reloads, or was never there at
// all gets the same answer. That matters because a save carries its own clip list — the server needs
// to know it anyway, so it might as well be the place a clip list can't be lost.
//
// There is exactly one queue. Keying it per browser would buy one thing — Chrome and Firefox on the
// same machine wouldn't share a list — at the cost of an identity cookie, a per-client cap, an idle
// sweep, and a set of tests whose only job is to prove one browser can't see another's grid. The app
// has no login and binds to loopback by default, so "whoever can reach the port" is already the
// reach; a second browser on the same machine is the same person.
//
// The queue is a *queue*, which is what decides its two lists. Clips sit in it waiting to be
// downloaded; a clip that saves leaves it and lands in `done`, the record of what this server has
// already written. Failed clips stay in the queue, because "retry" is pressing Download again and a
// second list of the same clips would be a thing to keep in step rather than a feature.
//
// Nothing here is written to disk. A queue is a few minutes of work the user is about to do, and a
// restart that lost it costs a re-fetch — which is cheap, because a profile read is one request and
// the clips themselves are on Medal's servers. Persisting it meant a file in the user's data folder,
// an atomic write, a corrupt-file rescue, a flush at shutdown, and a set of rules about what a
// half-saved grid means, all to save someone a click. So: a server restart empties the queue, the
// done list and the links-box draft with it. The clips already on disk are untouched.
//
// What's stored is deliberately the *display* state (title, thumbnail, size, whether it's ticked)
// and not the *work* state. Sizes and links are expensive to obtain, so they're worth keeping; a
// running scrape or save is a job with its own store and its own rules, and this module knows
// nothing about either.
//
// The queue is changed by *operations* — add these clips, remove those, tick these, record these
// sizes — and never by a page handing over a whole queue. That's what lets any tab write at any time:
// an operation only ever touches the fields it's named for, so a tab whose view is a minute out of
// date can't undo a link a job paid for by writing its own blank card over the stored one. A
// whole-queue write would have to be merged to be safe, and a merge has to guess whether a card it
// didn't receive means "removed" or "hasn't heard yet" — which is exactly the guess that used to need
// a pile of carry-across rules to get wrong safely.

import { clipIdFrom, clipKey } from "../../shared/medal-links.js";
import { insertAt } from "../../shared/grid-insert.js";
import { MAX_CARDS } from "../../shared/collection-limit.js";
import { sanitizeCard } from "./cards.js";

// The cap lives in shared/ so the page that explains a dropped tail can quote the same number the
// server enforces. Re-exported here for importers that already read it off the store.
export { MAX_CARDS };

/**
 * The store.
 *
 * There is no `file` option and no way to persist: everything below is process memory, and a new
 * instance starts empty. The tests construct one directly; the server uses the singleton at the
 * bottom of this file.
 */
export function createCollectionStore() {
  /** The queue: the clips waiting to be downloaded, in the order they sit. */
  let queue = [];

  /**
   * The clips this server has saved, oldest first.
   *
   * A clip arrives here the moment its file lands and leaves only when the user asks for it again
   * (`requeue`), removes it, or clears the record (`clearDone`). It's the answer to "what have I
   * already got?", and it's what makes re-fetching a profile cheap: a clip that's already been
   * written is known, so it isn't
   * queued a second time.
   */
  let done = [];

  /** The queue, or [] when nothing is waiting. */
  function get() {
    return queue;
  }

  /** The clips saved this session, oldest first. */
  function getDone() {
    return done;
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
  function byClipKey(cards) {
    const found = new Map();
    for (const card of cards) {
      const key = clipKey(card.link);
      if (key && !found.has(key)) found.set(key, card);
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
   * file back after deleting it — and "Download again" already lets them re-queue a saved clip by hand,
   * so refusing the same thing from a paste was a rule that only ever got in the way. Asking for one
   * makes the same move "Download again" makes: the record's card comes back onto the queue and its row
   * leaves the record, so a clip is never in both lists at once.
   *
   * A clip that's already queued is *left alone*, not overwritten, and a clip that's in the record comes
   * back as the server's card rather than the caller's. That's what makes an add from a stale tab
   * harmless: a page that has never heard of a clip can name it all it likes and can't replace the
   * stored card with its own blank one, so it can't undo a link a job paid for. Anything the page might
   * want to change about a clip it didn't add has its own operation, and each of those only ever touches
   * the fields it's named for.
   *
   * `at` is "start" or "end" — a profile read and a paste both go above what's already showing (see
   * docs/usage.md: new clips land on top), and "end" is for a caller that wants them below. The page
   * used to send a numeric index; nothing it does actually needs one, and an index is a claim about a
   * queue this tab may not be looking at.
   *
   * `after` is a clip *link*, and it's the exception that proves the rule above: the new cards go in
   * immediately behind that clip. It exists for the clip-lookup job, which adds a long paste to the
   * queue a handful at a time as the scrapes land and needs the second handful to sit under the first
   * rather than above it. That's safe in a way a page-side index isn't, because the caller is the
   * server itself — the job knows exactly which card it put in last, and nobody else's view of the
   * queue enters into it. A link that isn't in the queue (the user removed it mid-job) falls back to
   * `at`. It's deliberately not part of the HTTP `add` operation, which stays two-valued.
   *
   * Returns `{ cards, added, dropped, inserted }`: the queue, how many clips joined it, how many valid
   * clips the cap refused, and the cards that actually joined. The last is the one worth telling a
   * user about — a queue that quietly stops growing looks like the app is losing clips at random — and
   * `inserted` is for the server's own callers: a job that adds a paste a handful at a time has to
   * echo back what it stored, and the queue it was handed is no use for that.
   */
  function addClips(incoming, { at = "end", after = "" } = {}) {
    const known = byClipKey(queue);
    const recorded = byClipKey(done);
    const fresh = [];
    // The record's own cards, in the order they were asked for, moved back rather than replaced.
    const moved = [];
    for (const raw of Array.isArray(incoming) ? incoming : []) {
      const clean = sanitizeCard(raw);
      if (!clean) continue;
      const key = clipKey(clean.link);
      // A card with nothing to identify it can't be matched against anything, so it can only be new.
      if (key && known.has(key)) continue;
      // A clip the record holds goes back as the card the server has, not the one that asked: the
      // record's copy carries the url a link walk paid a clip page for and the size a probe measured,
      // and the tab asking is exactly the kind that has never heard of either. This is `requeue`'s move,
      // and "Download again" and a re-paste are the same request.
      const stored = key ? recorded.get(key) : null;
      if (stored) {
        recorded.delete(key);
        known.set(key, stored);
        moved.push(stored);
        fresh.push(stored);
        continue;
      }
      if (key) known.set(key, clean);
      fresh.push(clean);
    }
    if (!fresh.length) return { cards: queue, added: 0, dropped: 0, inserted: [] };

    // The cap counts both lists. A queue capped on its own would let a session that saved 5 000 clips
    // accept 5 000 more, and the page's notice ("the newest N weren't saved") would be describing a
    // total the server never agreed to hold.
    //
    // A clip moving back out of the record needs no slot of its own — it already occupies one — so only
    // a clip that isn't in either list is refused for room.
    const moving = new Set(moved);
    let slots = Math.max(0, MAX_CARDS - queue.length - done.length);
    const kept = [];
    for (const card of fresh) {
      if (moving.has(card)) kept.push(card);
      else if (slots > 0) {
        slots--;
        kept.push(card);
      }
    }
    const dropped = fresh.length - kept.length;
    if (!kept.length) return { cards: queue, added: 0, dropped, inserted: [] };

    // The record's copy goes with the card that came back for it. Leaving it would put the same clip in
    // both lists at once — two tiles, and two rows in the record the moment it saved again.
    if (moved.length) {
      for (const card of moved) unsave(card);
      done = done.filter((card) => !moving.has(card));
    }

    // The same rule the page applies to its own copy of the queue, so a paste that arrives in runs
    // lands in the same order in both places. See shared/grid-insert.js.
    queue = insertAt(queue, (card) => clipKey(card.link), kept, { at, after: clipKey(after) });
    return { cards: queue, added: kept.length, dropped, inserted: kept };
  }

  /**
   * Takes clips out of the queue *and* the done list, by link.
   *
   * Removal is its own operation rather than a side effect of a write that omits them, which is the
   * whole reason the queue used to need a whole-grid write: a page had to say "these are all the clips"
   * for a clip to be able to disappear. Naming the clips that left says the same thing in a few bytes,
   * and it can't accidentally delete what another tab added in the meantime.
   *
   * Both lists, because "remove this clip" means the same thing whichever one it's in — leaving a
   * hidden copy behind in the done list would be a clip the user deleted that still counts against the
   * cap and still shows up when they expand it.
   *
   * A link that isn't in either list is ignored — it may already have gone, from this tab or another.
   */
  function removeClips(links) {
    const wanted = new Set((Array.isArray(links) ? links : []).map((link) => clipKey(link)).filter(Boolean));
    if (!wanted.size) return { cards: queue, removed: 0 };

    const before = queue.length + done.length;
    queue = queue.filter((card) => !wanted.has(clipKey(card.link)));
    done = done.filter((card) => !wanted.has(clipKey(card.link)));
    return { cards: queue, removed: before - queue.length - done.length };
  }

  /**
   * Ticks or unticks queued clips.
   *
   * Ticking a box is the most common write there is, and it only ever changes one boolean — so it gets
   * an operation that only ever changes one boolean. A tick can't disturb a link because it never looks
   * at one.
   *
   * The queue only. A done clip isn't in the next download, so there's nothing for its tick to mean;
   * it gets its own "Download again" instead.
   *
   * `updates` is `[{ link, selected }]`; a link that isn't in the queue is ignored rather than added,
   * because selection is a property of a clip that's already there.
   */
  function setSelection(updates) {
    const byKey = new Map();
    for (const card of queue) {
      const key = clipKey(card.link);
      if (key && !byKey.has(key)) byKey.set(key, card);
    }
    let changed = 0;
    for (const update of Array.isArray(updates) ? updates : []) {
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
  function stampSizes(updates) {
    const byKey = byClipKey([...queue, ...done]);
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
   * A clip that isn't in the queue is ignored, and that's the case worth naming: the user can remove a
   * clip while the batch is running, and a card they've thrown away is not this server's to put back.
   *
   * Returns the moved card, or null when nothing moved, so a caller can tell a hit from a miss.
   */
  function markSaved(link, savedAs, savedAt) {
    const id = clipIdFrom(link);
    if (!id) return null;

    const index = queue.findIndex((card) => clipIdFrom(card.link) === id);
    if (index < 0) return null;

    const [card] = queue.splice(index, 1);
    // The name the server actually wrote, and the moment it wrote it. `savedAs` can't be re-derived
    // from the page's template — a batch de-dups collisions with `_2` suffixes that only the writer
    // saw — so it's recorded here and shown on the done card.
    card.savedAs = savedAs;
    card.savedAt = savedAt;
    // A clip that just saved isn't also a clip that failed, and leaving the old mark beside the new
    // badge would tell the user two things that can't both be true.
    clearFailure(card);
    done.push(card);
    return card;
  }

  /**
   * Marks a queued clip as failed by the last batch, by clip id, and says what the failure said.
   *
   * A failed clip stays in the queue — "retry" is pressing Download again — so the *fact* has to live
   * on the card. Without it, a reload leaves the user staring at a clip that looks exactly like the
   * ones still waiting, and a second tab never learns anything happened at all.
   *
   * A clip that isn't in the queue is ignored, as everywhere else: a card the user removed isn't this
   * server's to put back, and a failure about it is nobody's to record.
   *
   * Returns the number of cards marked, so a caller can tell a hit from a miss.
   */
  function markFailed(link, message, when) {
    const id = clipIdFrom(link);
    if (!id) return 0;

    let marked = 0;
    for (const card of queue) {
      if (clipIdFrom(card.link) !== id) continue;
      card.failed = true;
      card.failedAt = when;
      card.failedMessage = message;
      marked++;
    }
    return marked;
  }

  /** Forgets a card's failure mark. Exported through `requeue`; a saved card clears its own. */
  function clearFailure(card) {
    if (!card.failed && !card.failedAt && !card.failedMessage) return false;
    card.failed = false;
    card.failedAt = "";
    card.failedMessage = "";
    return true;
  }

  /**
   * Makes a record card into a queue card again: the old save's name goes, and so does any older
   * failure mark. A stale name reads as "this is already on disk under this name" for a file the next
   * batch may not write, and a "failed" badge on a card nobody has re-attempted yet is a verdict on a
   * batch that hasn't run. Shared by `requeue` and by an add that pulls a clip back out of the record.
   */
  function unsave(card) {
    card.savedAs = "";
    card.savedAt = "";
    clearFailure(card);
  }

  /**
   * Moves a done clip back into the queue, by link.
   *
   * This is the whole of "Download again": the clip leaves the done list and sits in the queue like
   * any other clip, so the next Download press takes it.
   *
   * It lands at the top of the queue, with the other newest clips, which is where a clip the user just
   * asked for belongs.
   *
   * Returns `{ cards, requeued }`: the queue and whether the clip was there to move.
   */
  function requeue(link) {
    const key = clipKey(link);
    if (!key) return { cards: queue, requeued: false };

    const index = done.findIndex((card) => clipKey(card.link) === key);
    if (index < 0) return { cards: queue, requeued: false };

    const [card] = done.splice(index, 1);
    unsave(card);
    queue = insertAt(queue, (other) => clipKey(other.link), [card], { at: "start" });
    return { cards: queue, requeued: true };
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
   * A clip that isn't in either list is ignored, exactly as in `markSaved`.
   *
   * Returns the number of cards stamped, so a caller can tell a hit from a miss.
   */
  function stampUrl(link, url) {
    const id = clipIdFrom(link);
    if (!id || !url) return 0;

    let stamped = 0;
    for (const card of [...queue, ...done]) {
      if (clipIdFrom(card.link) !== id) continue;
      if (card.url) continue;
      card.url = url;
      card.linkFailed = false;
      card.linkFailedAt = "";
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
   *
   * A clip that isn't in either list is ignored, as everywhere else here: a refusal about a clip the
   * user has already removed is nobody's business to re-add.
   */
  function stampLinkFailed(link, when) {
    const id = clipIdFrom(link);
    if (!id) return 0;

    let stamped = 0;
    for (const card of [...queue, ...done]) {
      if (clipIdFrom(card.link) !== id) continue;
      // A card that has a url was never refused; a refusal arriving after one is a stale answer from
      // a walk that started before the url landed.
      if (card.url) continue;
      card.linkFailed = true;
      card.linkFailedAt = when;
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
   * A card that has a url is left alone: it was never refused, and clearing a mark beside a real url
   * would be writing a fact that isn't true.
   */
  function clearLinkFailed(links) {
    const wanted = new Set((Array.isArray(links) ? links : []).map((link) => clipIdFrom(link)).filter(Boolean));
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
   * narrows the answer to those clips, which is how the page asks about one clip whose link just
   * landed.
   *
   * Copies, never the cards: a caller that kept a live reference could write through it and bypass
   * everything else in this file that owns the two lists.
   */
  function sizeTargets(links = null) {
    const wanted = links === null ? null : new Set((Array.isArray(links) ? links : []).map((link) => clipKey(link)).filter(Boolean));
    if (links !== null && !wanted.size) return [];

    const found = [];
    for (const card of [...queue, ...done]) {
      if (!card.url || card.probed) continue;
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
  function linkStateById(links) {
    const wanted = new Set((Array.isArray(links) ? links : []).map((link) => clipIdFrom(link)).filter(Boolean));
    const found = new Map();
    if (!wanted.size) return found;
    for (const card of [...queue, ...done]) {
      const id = clipIdFrom(card.link);
      // A copy, not the card itself: a caller that kept a live reference could write through it and
      // bypass everything else in this file that owns the two lists.
      if (id && wanted.has(id)) found.set(id, { url: card.url, linkFailed: card.linkFailed, linkFailedAt: card.linkFailedAt });
    }
    return found;
  }

  /**
   * Whole copies of the cards for `links`, as `clip id -> card`.
   *
   * `linkStateById` answers the same question for the link walk, which only ever needs three fields
   * and is called once a batch; this is for a caller that means to *use* the card — the download job,
   * which needs the url and the metadata of a clip it's about to write.
   */
  function cardsById(links) {
    const wanted = new Set((Array.isArray(links) ? links : []).map((link) => clipIdFrom(link)).filter(Boolean));
    const found = new Map();
    if (!wanted.size) return found;
    for (const card of [...queue, ...done]) {
      const id = clipIdFrom(card.link);
      // A copy, as everywhere else here: a caller that kept the card itself could write through it.
      if (id && wanted.has(id)) found.set(id, { ...card });
    }
    return found;
  }

  /**
   * Empties the queue, and only the queue.
   *
   * The done list stays. It's a record of what this server actually wrote to disk, and pressing
   * "Clear queue" throws away work in progress, not the history of work that finished — so the record
   * outlives the list it came from, and "Download again" still works afterwards. Wiping both meant the
   * one button on the bar that isn't labelled "undo" could quietly delete the only place a saved
   * clip's file name was shown.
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
   * of clips would quietly refuse every new add — the only cure was restarting the server.
   *
   * Nothing on disk is touched. This is the store's memory of what was written, not the files.
   *
   * Returns `{ cleared }` — whether there was anything to clear — in the shape the other operations
   * answer with, so the route can say what actually happened rather than what it was asked to do.
   */
  function clearDone() {
    const cleared = done.length > 0;
    done = [];
    return { cleared };
  }

  return {
    get,
    getDone,
    addClips,
    removeClips,
    setSelection,
    stampSizes,
    markSaved,
    markFailed,
    requeue,
    stampUrl,
    stampLinkFailed,
    clearLinkFailed,
    sizeTargets,
    linkStateById,
    cardsById,
    clearQueue,
    clearDone,
    /** Test hook: forget both lists. */
    reset: () => {
      queue = [];
      done = [];
    },
  };
}

export const collectionStore = createCollectionStore();
