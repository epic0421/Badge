// The queue, as the server holds it.
//
// The page asks the server for its clip lists (see ../../../src/queue/store.js), which means a
// reload, a duplicated tab, and a tab opened hours later all draw the same queue and the same done
// list without anything being copied between them — and the page stops being the place a clip list
// can be lost.
//
// There is one queue per server instance: the app has no login and binds to loopback by default, so
// whoever can reach the port is the same person.
//
// The page never sends the queue. It sends *operations* on it — add these clips, remove those, tick
// these, record these sizes, put this saved clip back — and each one answers with what the server now
// holds. That's what lets any tab write at any moment without a lock or a version number: an
// operation can only change the fields it names, so a tab whose view is a minute out of date can't
// undo a link a job paid for. A whole-queue write would need the server to guess whether a card it
// didn't receive means "removed" or "hasn't heard yet", and that guess is what used to need a pile of
// carry-across rules to be safe.
//
// Two of the facts about a clip are *not* the page's to write: `savedAs`/`savedAt` (which file a save
// wrote, and when) and `failed`/`failedMessage` (whether the last batch could write it). The save
// records both itself, as each file lands or fails, because a batch runs on the server's clock and can
// finish with every tab closed. So `cardForClip` below doesn't send them, and a page that has them
// only ever got them from the server.
//
// Membership changes (an add, a remove, a tick) go straight away: they're small, they're what the
// user just did, and there's nothing to gain from batching them. Sizes are the one thing batched,
// because a big profile's sizes land a hundred at a time and each report is a write.
//
// Every function here is best-effort. A queue is a convenience: if the server is unreachable, the
// page still shows whatever it's holding and the user can still start a save. So nothing throws — a
// failed read means "nothing stored", and a failed write comes back as `{ ok: false, reason }` so the
// caller can decide whether to say anything.
//
// `createQueueSync` at the bottom is the machinery that decides *when* those writes happen: the
// debounced size report, the retry-and-report behaviour when a write is refused, and the guard that
// stops the page writing back the grid it has just painted from the server. It takes its collaborators
// (the tab bridge, the status line, whether a save owns the grid) as arguments so it can be driven
// from a test without a page.

import { state } from "./state.js";
// Relative, not the "@shared/" import-map specifier: this module is loaded directly by `node --test`.
import { clipFromCard } from "./download.js";
import { KEEPALIVE_BODY_BUDGET_BYTES } from "../lib/http.js";
import { clipKey } from "../../../shared/medal-links.js";

/**
 * The card form of a clip: what the server stores, and what `clipFromCard` in ../app/download.js
 * turns back into a clip.
 *
 * `sizeProbed` and `linkFailed` are sent because they're the two facts a page can't cheaply rediscover.
 * Sizes cost a CDN round trip each, and a disguised clip's link costs a whole clip page — so a reload
 * that lost them would re-pay for both, and would show a "still counting" plus sign over sizes it
 * already had.
 *
 * What's *not* here is what the save owns: `savedAs`/`savedAt` and `failed`/`failedMessage`. A page
 * that echoed those back would be claiming a fact it only ever heard from the server, and the one
 * place it could be wrong is the moment it matters — mid-batch, from a snapshot it joined late.
 *
 * Nor is there a filename. The page used to build one and store it so a restored card could preview
 * the name it *would* get; now the server builds names when a batch starts, so a stored name would
 * be a guess about settings that may have changed since, and `savedAs` already carries the one name
 * that's real.
 */
export function cardForClip(clip) {
  return {
    title: clip.title ?? "",
    game: clip.game ?? "",
    username: clip.username ?? "",
    thumbnail: clip.thumbnail ?? "",
    link: clip.link ?? "",
    url: clip.url ?? "",
    date: clip.date ?? null,
    size: clip.sizeBytes || 0,
    selected: clip.selected !== false,
    probed: clip.sizeProbed === true,
    linkFailed: clip.linkFailed === true,
    // When Medal refused, so a reload knows whether the refusal is still inside the wait (see
    // ../../../shared/link-retry.js). Absent on a clip that was never refused.
    ...(clip.linkFailed && clip.linkFailedAt ? { linkFailedAt: clip.linkFailedAt } : {}),
  };
}

// The keepalive budget lives with the fetch helper (../lib/http.js) now that the links-box draft
// flushes on the same rule the grid's writes do. Re-exported for the tests that read it from here.
export { KEEPALIVE_BODY_BUDGET_BYTES } from "../lib/http.js";

/**
 * Sends one operation and reads back the grid it produced.
 *
 * Every write the page makes goes through here, which is the only place that knows the shape of a
 * reply: `{ ok: true, clips, …counts }` when the server applied it, `{ ok: false, reason }` where
 * `reason` is `"unreachable"` or the status it answered with. "The server isn't there" and "the server
 * refused this" are different problems for a caller that has to explain itself, so both come back.
 *
 * `keepalive` asks the browser to finish the request after the page is gone, which is the only way a
 * write made from `pagehide` has a chance of arriving. Only small operations are ever sent that way —
 * the browser gives every keepalive request on an origin a shared 64 KiB budget and *fails* the
 * request outright when it's over, which is another reason the page doesn't send grids.
 */
async function sendOp(payload, { signal, keepalive = false } = {}) {
  const body = JSON.stringify(payload);
  // `"auto"` means "keepalive if it can possibly work". The browser doesn't downgrade an oversized
  // keepalive request, it rejects it outright, so asking unconditionally would turn a write that had
  // a chance into one that had none.
  const useKeepalive = keepalive === "auto" ? body.length <= KEEPALIVE_BODY_BUDGET_BYTES : keepalive;
  let response;
  try {
    response = await fetch("/queue", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
      signal,
      keepalive: useKeepalive,
    });
  } catch {
    return { ok: false, reason: "unreachable" };
  }
  if (!response.ok) return { ok: false, reason: response.status };
  const parsed = await response.json().catch(() => null);
  return {
    ok: true,
    clips: Array.isArray(parsed?.clips) ? parsed.clips : null,
    done: Array.isArray(parsed?.done) ? parsed.done : null,
    added: Number(parsed?.added) || 0,
    dropped: Number(parsed?.dropped) || 0,
    removed: Number(parsed?.removed) || 0,
  };
}

/**
/**
 * Lays the server's two lists over the page's, and returns both to show.
 *
 * Membership and order follow the server's cards exactly — a clip the server doesn't list in a given
 * list isn't in it, whatever this tab thought — but a clip both sides have keeps *its own object*,
 * with its identity intact. That matters because the size pump and the link walk hold references to
 * the clip objects they're working on, and swapping those out for look-alikes would leave a probe
 * writing its answer into an object nothing is displaying any more.
 *
 * The pool both lists are matched against is the page's *two* lists together, which is what lets a
 * clip move between them without being rebuilt: a save that moved a clip from the queue to the done
 * list, or a "Download again" that moved it back, lands on the same object the page was already
 * drawing. Rebuilding it would drop the size the pump is about to write into it.
 *
 * Matching is one-object-per-card, and that's the whole trick now that a clip can hold several record
 * rows. A queue tile is matched by clip key (a clip is only ever queued once, so its key names the one
 * tile); a record row is matched by its `doneId` first and by clip key only as a fallback, and each
 * page object is claimed by at most one card. So two rows of one clip land on two objects instead of
 * collapsing onto one — and a clip that's on the queue *and* in the record at once (asked for again
 * after saving) keeps its two separate objects.
 *
 * Fields are copied rather than the object replaced, with one exception following one rule: a value
 * this page has and the server's copy doesn't is kept. That's how a video link resolved a moment
 * before a sibling's write landed survives without re-paying a whole clip page for it. Everything the
 * save owns — `savedAs`/`savedAt`, `failed`/`failedMessage` — always follows the server, because the
 * save wrote it and this page only ever heard about it second-hand.
 */
export function mergeStoredLists(queue, done, cards) {
  // The page's objects, bucketed by clip key and by which list they're in, so a queue card prefers a
  // queued object and a record card prefers a record object — and a clip that's in both lists keeps
  // both of its objects rather than one being pulled sideways into the other list.
  const queued = new Map();
  const recorded = new Map();
  const byDoneId = new Map();
  const bucket = (map, clip) => {
    const key = clipKey(clip.link);
    if (!key) return;
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(clip);
  };
  for (const clip of queue) bucket(queued, clip);
  for (const clip of done) {
    bucket(recorded, clip);
    if (clip.doneId) byDoneId.set(clip.doneId, clip);
  }

  // Hands out the first not-yet-claimed object in a bucket, marking it claimed so no second card can
  // take it. Returns null when the bucket is empty or everything in it is already spoken for.
  const claimed = new Set();
  const take = (map, key) => {
    const list = map.get(key);
    if (!list) return null;
    for (const clip of list) {
      if (!claimed.has(clip)) {
        claimed.add(clip);
        return clip;
      }
    }
    return null;
  };

  // Copies the server's card onto a page object. `doneId` follows the card: a queue tile carries none,
  // a record row carries its own.
  const adopt = (clip, fresh, doneId) => {
    if (fresh.url || !clip.url) clip.url = fresh.url;
    clip.title = fresh.title;
    clip.game = fresh.game;
    clip.username = fresh.username;
    clip.thumbnail = fresh.thumbnail;
    clip.date = fresh.date;
    clip.sizeBytes = fresh.sizeBytes;
    clip.sizeProbed = fresh.sizeProbed;
    clip.linkFailed = fresh.linkFailed;
    clip.linkFailedAt = fresh.linkFailedAt ?? "";
    clip.selected = fresh.selected;
    clip.savedAs = fresh.savedAs ?? "";
    clip.savedAt = fresh.savedAt ?? "";
    clip.doneId = doneId;
    clip.failed = fresh.failed === true;
    clip.failedAt = fresh.failedAt ?? "";
    clip.failedMessage = fresh.failedMessage ?? "";
    return clip;
  };

  const clips = (Array.isArray(cards?.clips) ? cards.clips : []).map((card) => {
    const fresh = clipFromCard(card);
    const key = clipKey(fresh.link);
    // A queue tile prefers a queued object, then falls back to a record object — which is the move
    // case: a "Download again" the server has already made, whose card the page still holds in `done`.
    const clip = (key && (take(queued, key) ?? take(recorded, key))) || null;
    return clip ? adopt(clip, fresh, "") : fresh;
  });

  const mergedDone = (Array.isArray(cards?.done) ? cards.done : []).map((card) => {
    const fresh = clipFromCard(card);
    const key = clipKey(fresh.link);
    // A record row prefers its own object by `doneId` — the only handle that survives a clip holding
    // several rows — then any unclaimed record object for the clip, then a queued one (the save that
    // just moved a clip out of the queue).
    const byId = card.doneId ? byDoneId.get(card.doneId) : null;
    const clip = (byId && !claimed.has(byId) && (claimed.add(byId), byId)) || take(recorded, key) || take(queued, key) || null;
    return clip ? adopt(clip, fresh, fresh.doneId ?? "") : fresh;
  });

  return { clips, done: mergedDone };
}

/**
 * Lays the server's done list over the page's, while a batch is still running.
 *
 * `mergeStoredLists` can't do this job: it replaces *both* lists, and mid-batch the queue the page is
 * showing is the batch's own work list, which the running snapshot has stopped re-sending — so a full
 * merge would paint the server's queue over a progress bar that's counting something else.
 *
 * So this moves one thing and one thing only: a clip the server has written. It leaves the queue's
 * order and every clip object it already had alone, and it never adds a clip to the queue — a card the
 * user took off the list mid-batch stays off.
 *
 * Matching is one-object-per-card, exactly as in `mergeStoredLists`: a saved row prefers the page's
 * object with its `doneId`, then an unclaimed record object for the clip, then a queued one (the save
 * that just moved a clip out of the queue). So a clip that already had a row in the record and is
 * saved again this batch keeps its old row *and* gains a new one, rather than the two collapsing.
 *
 * Only the two facts the server owns are copied across (`savedAs`/`savedAt`) and the failure mark it
 * clears. A size is deliberately left as the page has it: the page probed that number, and the
 * batch's card echoes the claim it was given rather than something fresher.
 */
export function mergeSavedLists(queue, done, cards) {
  const saved = Array.isArray(cards) ? cards : [];
  const recorded = new Map();
  const queued = new Map();
  const byDoneId = new Map();
  const bucket = (map, clip) => {
    const key = clipKey(clip.link);
    if (!key) return;
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(clip);
  };
  for (const clip of done) {
    bucket(recorded, clip);
    if (clip.doneId) byDoneId.set(clip.doneId, clip);
  }
  for (const clip of queue) bucket(queued, clip);
  const inQueue = new Set(queue);

  const claimed = new Set();
  const movedFromQueue = new Set();
  const take = (map, key) => {
    const list = map.get(key);
    if (!list) return null;
    for (const clip of list) {
      if (!claimed.has(clip)) {
        claimed.add(clip);
        return clip;
      }
    }
    return null;
  };

  const merged = [];
  for (const card of saved) {
    const key = clipKey(card.link);
    const byId = card.doneId ? byDoneId.get(card.doneId) : null;
    const clip = (byId && !claimed.has(byId) && (claimed.add(byId), byId)) || take(recorded, key) || take(queued, key) || null;
    if (!clip) {
      merged.push(clipFromCard(card));
      continue;
    }
    // Only a clip this page was *queueing* leaves the queue; one it already held in the record stays
    // there and simply gains the save's marks.
    if (inQueue.has(clip)) movedFromQueue.add(clip);
    clip.savedAs = card.savedAs ?? "";
    clip.savedAt = card.savedAt ?? "";
    clip.doneId = card.doneId ?? "";
    // `markSaved` clears the failure server-side, so a clip that has since been written must not
    // still be wearing the badge of a batch that couldn't write it.
    clip.failed = false;
    clip.failedAt = "";
    clip.failedMessage = "";
    merged.push(clip);
  }

  return { clips: queue.filter((clip) => !movedFromQueue.has(clip)), done: merged };
}

/**
 * Both lists as the server holds them, as `{ clips, done }`, or null when the server couldn't be
 * reached.
 *
 * A server that answers with only `clips` — an older build — is treated as answering with an empty
 * done list rather than as a failure: the queue is the part worth insisting on, and a page that
 * refused to draw a queue it had been handed would be a worse outcome than a done list that looks
 * empty for a reload.
 */
export async function loadQueue({ signal } = {}) {
  try {
    const response = await fetch("/queue", { signal });
    if (!response.ok) return null;
    const body = await response.json();
    if (!Array.isArray(body.clips)) return null;
    return { clips: body.clips, done: Array.isArray(body.done) ? body.done : [] };
  } catch {
    return null;
  }
}

/**
 * Empties the queue, leaving the done list.
 *
 * The answer carries what's left — an empty queue and the record of what's been saved — but this only
 * reports whether the server agreed, because the page already dropped its own queue and has no reason
 * to re-read a done list it isn't changing.
 */
export async function clearStoredQueue({ signal } = {}) {
  try {
    const response = await fetch("/queue", { method: "DELETE", signal });
    return response.ok;
  } catch {
    return false;
  }
}

// ---- When the writes happen ----

// How long a size report waits. A profile's sizes land a hundred at a time, and one report per quiet
// gap says the same thing as one report per clip.
const SIZE_DEBOUNCE_MS = 400;
// …but never longer than this. A link walk on a big profile feeds the size pump for minutes, and a
// debounce alone would sit out the whole thing and persist nothing until it ended — so a reload
// mid-pass would re-pay for every size so far. This puts a floor under how much work a reload costs.
const SIZE_MAX_WAIT_MS = 5_000;
// A write the server hasn't accepted is tried again a few times, then given up on and reported. A
// server that's refusing the body will keep refusing it, and hammering it doesn't help anybody.
const WRITE_MAX_ATTEMPTS = 3;
const WRITE_RETRY_MS = 400;
/** One update record for a clip. Keyed by link, which is what identifies a clip everywhere else. */
export const selectionUpdate = (clip) => ({ link: clip.link ?? "", selected: clip.selected !== false });

/** One size record for a clip. `probed` with size 0 means "asked, and there's no answer", which is worth storing. */
export const sizeUpdate = (clip) => ({ link: clip.link ?? "", size: clip.sizeBytes || 0, probed: clip.sizeProbed === true });

/**
 * The write scheduler for the grid the page is showing.
 *
 * It owns three things the page can't do without: the queue of membership changes the server hasn't
 * accepted yet (retried in order, so a later remove can't overtake an earlier add and bring the clip
 * back), the batched size report, and the retry-and-report behaviour when a write is refused.
 *
 * Collaborators come in as arguments so this can be driven from a test with no page:
 *   `announce`     — tell sibling tabs the grid changed (the tab bridge's `announceQueue`)
 *   `setStatus`    — put a sentence in the status line when a write fails
 *   `setCapNotice` — show or hide the line saying the queue is over the ceiling (see
 *                    `setCapNotice` in ../ui/render.js). Separate from the status line on purpose: the
 *                    status line is a running commentary, and a lost-clips warning that disappears
 *                    because a size probe happened to finish is a warning nobody read.
 *   `isLocked`     — true while a save owns the grid, which blocks membership writes (see `addClips`)
 */
export function createQueueSync({
  announce = () => {},
  setStatus = () => {},
  setCapNotice = () => {},
  isLocked = () => false,
} = {}) {
  /**
   * Membership changes the server hasn't accepted yet, oldest first.
   *
   * Order is the reason this is a queue rather than "send it now and shrug if it fails": an add and a
   * later remove of the same clip have to reach the server that way round, or the clip comes back. So
   * while anything is owed, a fresh operation joins the back of the queue instead of jumping ahead.
   */
  let owed = [];
  let owedTimer = null;
  /** Drains in flight, so two callers can't both start on the front of the queue. */
  let sending = false;
  /** The drain currently running, so `flushPending` can wait for it too. */
  let draining = null;
  /** Failed drains in a row, so a refusing server isn't hammered. */
  let attempts = 0;

  /** Sizes this page has learned that the server doesn't have, as `link -> update`. */
  const sizes = new Map();
  let sizeTimer = null;
  /** When the current run of sizes started waiting. 0 means nothing is. */
  let sizesSince = 0;

  const describe = (reason) =>
    reason === "unreachable"
      ? "Can't reach the server — your queue isn't saved yet."
      : `The server wouldn't store your queue (HTTP ${reason}) — it may be too large.`;

  function armOwed(delay = 0) {
    if (owedTimer !== null || !owed.length) return;
    owedTimer = setTimeout(() => {
      owedTimer = null;
      void drain();
    }, delay);
  }

  /**
   * Runs the queue, oldest first, stopping at the first refusal.
   *
   * Stopping rather than skipping is the point: applying a later operation while an earlier one is
   * still owed would apply the page's changes out of order.
   *
   * Giving up leaves the queue where it is. Emptying it would throw away every change the user made
   * during the outage — a delete that never lands is a clip that comes back on reload — while
   * retaining it costs nothing: nothing is retried until the next write or a page going away, so a
   * server that's down isn't hammered, and the next thing the user does heals the whole queue.
   */
  function drain() {
    // A drain already running owns the queue; a second caller waits for that one rather than
    // starting a competing pass over the same operations.
    draining ??= runDrain().finally(() => {
      draining = null;
    });
    return draining;
  }

  async function runDrain() {
    sending = true;
    while (owed.length) {
      const op = owed[0];
      const answer = await sendOp(op);
      if (!answer.ok) {
        sending = false;
        // Try again a bounded number of times, then say so and stop — the page keeps showing what the
        // user did, and the status line is what tells them the server doesn't have it yet.
        if (++attempts < WRITE_MAX_ATTEMPTS) armOwed(WRITE_RETRY_MS);
        else {
          attempts = 0;
          setStatus(describe(answer.reason));
        }
        return;
      }
      owed.shift();
      attempts = 0;
      announce();
      // The server kept only the first MAX_CARDS clips and refused the rest. Say so — a queue
      // that quietly stops growing looks like the app is dropping clips at random. It goes in the cap
      // notice rather than the status line so it survives whatever the page says next, and it's the
      // renderer that clears it once the grid is back under the ceiling.
      if (op.op === "add" && answer.dropped) setCapNotice(answer.dropped);
    }
    sending = false;
  }

  /**
   * Runs the queue now and resolves once it's empty.
   *
   * Awaits a drain that's already in flight rather than starting one: a caller that just queued an
   * operation and wants the server caught up needs *that* operation sent too, not merely a fresh pass
   * that finds the queue busy and gives up.
   */
  async function drainNow() {
    if (owedTimer !== null) {
      clearTimeout(owedTimer);
      owedTimer = null;
    }
    if (sending) return drain();
    if (!owed.length) return;
    return drain();
  }

  /**
   * Queues one membership operation and starts it.
   *
   * Refused while a save owns the grid: the tiles under a progress bar are the *batch's* work list,
   * not the user's working list, and writing that over their queue would quietly mark every clip
   * in the batch selected (a job's cards carry no selection — the batch *is* what they chose). The
   * batch is already durable as a job, so nothing is lost by leaving the stored queue alone until
   * it ends.
   */
  function send(op) {
    if (isLocked()) return;
    owed.push(op);
    // In backoff after a refusal: a fresh operation joins the queue but doesn't cut the wait short,
    // or every click the user makes during an outage would be an immediate retry.
    if (attempts > 0) return armOwed(WRITE_RETRY_MS);
    // `drain` sets `sending` before its first await, so this is race-free without a lock.
    if (!sending) void drain();
  }

  /**
   * Puts clips on the server's grid.
   *
   * `at` is "start" (a profile read lands above what's showing) or "end" (a paste below). The server
   * dedupes by clip, so a scrape that streams the same clip twice, or a page that re-runs a fetch,
   * can't produce a second tile.
   *
   * `job` names the profile scrape the clips came from, when they did. It's the server's handle for
   * refusing them if its queue was emptied while this write was on the way — see `isDiscardedJob` in
   * ../../../src/jobs/profile-jobs.js. A pasted-link lookup sends nothing here at all (its job writes
   * its own cards), so only a scrape's adds carry it.
   */
  const addClips = (clips, at = "end", job = "") => {
    if (!clips.length) return;
    send({ op: "add", at, clips: clips.map(cardForClip), ...(job ? { job } : {}) });
  };

  /**
   * Takes one clip off the grid.
   *
   * A queue tile is named by its link; a record row by its `doneId`, because the same clip can hold
   * several rows and the X the user pressed is on one of them. The two handles are mutually exclusive
   * on a given object — a queue tile carries no `doneId` — so this picks the right one from the clip.
   */
  const removeClip = (clip) => {
    if (clip?.doneId) {
      send({ op: "remove", links: [], doneIds: [clip.doneId] });
      return;
    }
    const link = clip?.link ?? "";
    if (link) send({ op: "remove", links: [link] });
  };

  /**
   * Takes a whole set of clips off the grid in one operation.
   *
   * The server's `remove` takes both handles at once, so "Remove all failed" is one request rather
   * than a queue of them — and one request is one thing that can fail, rather than a hundred of which
   * thirty-seven did. Queue tiles go in `links`, record rows in `doneIds`; a set that's all one kind
   * sends the other half empty.
   */
  const removeClips = (clips) => {
    const links = [...new Set(clips.filter((clip) => !clip?.doneId).map((clip) => clip?.link ?? "").filter(Boolean))];
    const doneIds = [...new Set(clips.map((clip) => clip?.doneId).filter(Boolean))];
    if (links.length || doneIds.length) send({ op: "remove", links, doneIds });
  };

  /**
   * Persists a selection change on its own, without re-sending anything else.
   *
   * A tick is a change to the grid like any other, so siblings hear about it too. They can't be told
   * by the request itself: the write reaches the server, and the server has no way to speak back to
   * the other tabs. Without the announcement a tick lands everywhere instantly except in the tabs that
   * were already open, which only catch up when they next load.
   */
  const persistSelection = (clips) => {
    if (clips.length) send({ op: "select", updates: clips.map(selectionUpdate) });
  };

  /**
   * Puts a saved clip back on the queue — the whole of "Download again".
   *
   * It's an `add`, not a move: the server seeds a fresh queue card from the record's copy (so the
   * resolved url and measured size aren't re-paid for) and leaves the clip's done row exactly where it
   * was. Pressing it on one of several rows of the same clip copies the clip again and touches none of
   * the rows — the row is a record of a save that already happened, and asking for another copy says
   * nothing about it. If the clip is already queued, the add dedupes and nothing changes.
   *
   * It goes through the same ordered queue as any other add or remove, which matters here in a way it
   * doesn't for a tick: a "Download again" and a later remove of the same clip have to reach the server
   * that way round, or the clip the user just took off the list comes back.
   */
  const downloadAgain = (clip) => {
    const link = clip?.link ?? "";
    if (!link) return;
    // `at: "start"` so the clip lands with the other newest clips, where a clip the user just asked for
    // belongs — the same place a fresh fetch lands.
    send({ op: "add", at: "start", clips: [cardForClip(clip)] });
  };

  /**
   * Empties the done list, and reports whether the server agreed.
   *
   * It goes through the same ordered queue as a "Download again" or a remove, so a clear can't overtake the
   * "Download again" the user pressed a moment before it. Unlike those, the caller needs the answer
   * rather than fire-and-forget: the button is taken out for the length of the write, and it should
   * only come back once the record is actually gone.
   *
   * Refused while a save owns the grid, exactly as a membership write is — the batch is moving clips
   * into the record as it goes, and emptying it underneath would drop the ones already written.
   */
  async function clearDone() {
    if (isLocked()) return false;
    send({ op: "clearDone" });
    await drainNow();
    return !owed.some((op) => op.op === "clearDone");
  }

  function armSizes() {
    if (sizeTimer !== null || !sizes.size) return;
    const now = Date.now();
    sizesSince ||= now;
    // A size that arrives while an old report is still waiting normally just resets the clock. Once the
    // wait has outlived SIZE_MAX_WAIT_MS it doesn't: it goes now, so a long stream of sizes is written
    // as a stream of reports rather than one at the very end.
    const overdue = now - sizesSince >= SIZE_MAX_WAIT_MS;
    sizeTimer = setTimeout(() => {
      sizeTimer = null;
      sizesSince = 0;
      void flushSizes();
    }, overdue ? 0 : SIZE_DEBOUNCE_MS);
  }

  /**
   * Queues the sizes of these clips for the next report.
   *
   * Unlike a membership change, a size is worth batching: a thousand clips sized over a minute is a
   * handful of reports rather than a thousand, and a report that hasn't landed yet costs nothing to
   * repeat — the server ignores a size for a clip it doesn't have, and re-writing one it does is a
   * no-op.
   */
  function reportSizes(clips) {
    for (const clip of clips) {
      const update = sizeUpdate(clip);
      if (!update.link || (!update.probed && !update.size)) continue;
      sizes.set(update.link, update);
    }
    armSizes();
  }

  async function flushSizes() {
    if (!sizes.size) return;
    const updates = [...sizes.values()];
    sizes.clear();
    const answer = await sendOp({ op: "sizes", updates });
    if (!answer.ok) {
      // Put them back so the next report carries them, but bound the retries like everything else:
      // a size the server never got is the cheapest thing to lose, since re-probing costs a round trip
      // rather than a clip page.
      for (const update of updates) if (!sizes.has(update.link)) sizes.set(update.link, update);
      if (++attempts < WRITE_MAX_ATTEMPTS) armSizes();
      else {
        sizes.clear();
        attempts = 0;
        setStatus(describe(answer.reason));
      }
    }
  }

  /**
   * Writes now whatever is waiting, otherwise does nothing.
   *
   * Called just before a save starts: the save locks the grid from here on, so a clip added or a tick
   * made seconds before pressing Download would otherwise never reach the server.
   */
  async function flushPending() {
    if (sizeTimer !== null) {
      clearTimeout(sizeTimer);
      sizeTimer = null;
      sizesSince = 0;
    }
    await drainNow();
    await flushSizes();
  }

  /** Forgets everything waiting. Called by "Clear queue", so a queued add can't resurrect it. */
  function stopPending() {
    if (owedTimer !== null) {
      clearTimeout(owedTimer);
      owedTimer = null;
    }
    if (sizeTimer !== null) {
      clearTimeout(sizeTimer);
      sizeTimer = null;
    }
    owed = [];
    sizes.clear();
    sizesSince = 0;
    attempts = 0;
  }

  /**
   * The last writes a page makes before it's gone, in whichever form can still arrive.
   *
   * A request started from `pagehide` is only finished by the browser if it's small — the keepalive
   * budget is 64 KiB per origin, and the browser *fails* (not downgrades) a request over it. That's
   * the reason the page never had a big write to worry about here: an operation is a handful of clips,
   * so the last half-second of work is cheap enough to survive on its own.
   *
   * Everything still owed goes out in order, then the sizes. `keepalive: "auto"` asks for the flag on
   * any body that fits and leaves it off on one that doesn't, because a request that can't fit is a
   * request that's guaranteed to be dropped.
   */
  async function flushOnLeave() {
    if (owedTimer !== null) {
      clearTimeout(owedTimer);
      owedTimer = null;
    }
    if (sizeTimer !== null) {
      clearTimeout(sizeTimer);
      sizeTimer = null;
      sizesSince = 0;
    }
    // Everything owed goes out again, including the operation a drain may have on the wire right
    // now: that one was sent without `keepalive`, so the browser is free to drop it mid-unload, and
    // every operation here is idempotent — an add dedupes, a remove of a gone clip is a no-op, a
    // tick or a size written twice is the same grid.
    const leaving = [...owed];
    owed = [];
    for (const op of leaving) await sendOp(op, { keepalive: "auto" });

    if (!sizes.size) return;
    const updates = [...sizes.values()];
    sizes.clear();
    await sendOp({ op: "sizes", updates }, { keepalive: "auto" });
  }

  return {
    addClips,
    removeClip,
    removeClips,
    downloadAgain,
    clearDone,
    persistSelection,
    reportSizes,
    flushPending,
    flushOnLeave,
    stopPending,
  };
}
