// The grid, as the server holds it.
//
// The page asks the server for its clip list (see ../../../src/collection/store.js), which means a
// reload, a duplicated tab, and a tab opened hours later all draw the same grid without anything
// being copied between them — and the page stops being the place a clip list can be lost.
//
// There is one grid per server instance: the app has no login and binds to loopback by default, so
// whoever can reach the port is the same person.
//
// Three writes, matching the three things the page actually does: `saveCollection` says "this is the
// grid", `patchSelection` says "this clip is ticked", and `patchCards` says "these few cards changed" —
// the last one only for the write a page makes as it's being torn down, which is the one write that
// can't afford the grid. A full write is never merged, and a card patch can never remove a card,
// because a card missing from a write has to mean "removed" — the alternative is a clip that silently
// vanishes from somebody's list.
//
// Every function here is best-effort. A collection is a convenience: if the server is unreachable, the
// page still shows whatever it's holding and the user can still start a save. So nothing throws — a
// failed read means "nothing stored", and a failed write comes back as `{ ok: false, reason }` so the
// caller can decide whether to say anything.
//
// `createCollectionSync` at the bottom is the machinery that decides *when* those writes happen: the
// debounced full-grid push, the diff that makes the write-on-unload small enough to survive, and the
// bookkeeping of what the server already holds. It lives here next to the writes it drives, and takes
// its collaborators (the tab bridge, the status line, whether a save owns the grid) as arguments so it
// can be driven from a test without a page.

import { state } from "./state.js";
import { makeFilename } from "../lib/filename.js";
// Relative, not the "@shared/" import-map specifier: this module is loaded directly by `node --test`.
import { clipFromCard } from "./download.js";
import { clipKey } from "../../../shared/medal-links.js";
import { MAX_CARDS } from "../../../shared/collection-limit.js";

/**
 * The card form of a clip: what the server stores, and what `clipFromCard` in ../app/download.js
 * turns back into a clip.
 *
 * `sizeProbed` and `linkFailed` are sent because they're the two facts a page can't cheaply rediscover.
 * Sizes cost a CDN round trip each, and a disguised clip's link costs a whole clip page — so a reload
 * that lost them would re-pay for both, and would show a "still counting" plus sign over sizes it
 * already had. `savedAs`/`savedAt` are sent for the same reason: they record something that already
 * happened, and nothing on the page can work out afterwards whether a clip was saved.
 */
export function cardForClip(clip) {
  return {
    title: clip.title ?? "",
    // The page's own filename stem, so a restored card previews the name it will be saved under.
    name: makeFilename(clip),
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
    // The file this clip was saved as, and when — absent until a save has written it.
    ...(clip.savedAs ? { savedAs: clip.savedAs } : {}),
    ...(clip.savedAt ? { savedAt: clip.savedAt } : {}),
  };
}

/**
 * Sends the whole grid.
 *
 * Resolves `{ ok: true, clips }` with the cards the server kept, or `{ ok: false, reason }` where
 * `reason` is `"unreachable"` or the status the server answered with. A caller that only cares
 * whether the write landed can test `ok`; one that has to explain the failure to a user has the
 * status to explain it with — "the server refused this collection" and "the server isn't there" are
 * different problems, and a grid of five thousand clips being refused is a different problem again
 * from a network blip.
 *
 * `keepalive` asks the browser to finish the request after the page is gone, which is the only way a
 * write made from `pagehide` has a chance of arriving. Pass `"auto"` to have it decided by size:
 * the browser gives every keepalive request on an origin a shared 64 KiB budget and *fails* the
 * request outright when it's over, so the flag is only worth setting on a body that fits.
 */
export async function saveCollection(clips, { signal, keepalive = false } = {}) {
  const body = JSON.stringify({ clips: clips.map(cardForClip) });
  // A Blob reports the UTF-8 length without the caller having to count it, and a body already over
  // budget can't fit whatever the encoding turns out to be.
  const fits = body.length <= KEEPALIVE_BODY_BUDGET_BYTES || new Blob([body]).size <= KEEPALIVE_BODY_BUDGET_BYTES;

  let response;
  try {
    response = await fetch("/collection", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body,
      signal,
      keepalive: keepalive === "auto" ? fits : keepalive,
    });
  } catch {
    return { ok: false, reason: "unreachable" };
  }
  if (!response.ok) return { ok: false, reason: response.status };
  const parsed = await response.json().catch(() => null);
  // `dropped` is how many clips the server's card cap cut off the end of the grid. It's absent when
  // nothing was dropped, so the common case carries no extra field.
  return {
    ok: true,
    clips: Array.isArray(parsed?.clips) ? parsed.clips : null,
    dropped: Number(parsed?.dropped) || 0,
  };
}

// The browser's shared keepalive budget per origin is 64 KiB; the margin is for the headers and for
// the fact that the budget is shared with any other keepalive request the page has outstanding.
export const KEEPALIVE_BODY_BUDGET_BYTES = 60_000;

/**
 * Updates whole cards without re-sending the grid.
 *
 * The one write that can't afford the grid: the save a page makes as the browser tears it down. A
 * request started from `pagehide` is only finished by the browser if it's small, and a five-thousand
 * clip grid isn't — so the page sends the handful of clips whose size or link landed in the last few
 * seconds instead.
 *
 * Upsert only. A merge can't say "this clip is gone", so a patch is never the right write after a
 * clip was added or removed; the caller has to notice that and send the grid.
 */
export async function patchCards(clips, { signal, keepalive = false } = {}) {
  const body = JSON.stringify({ cards: clips.map(cardForClip) });
  const fits = body.length <= KEEPALIVE_BODY_BUDGET_BYTES || new Blob([body]).size <= KEEPALIVE_BODY_BUDGET_BYTES;

  let response;
  try {
    response = await fetch("/collection", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body,
      signal,
      keepalive: keepalive === "auto" ? fits : keepalive,
    });
  } catch {
    return { ok: false, reason: "unreachable" };
  }
  if (response.status === 404) return { ok: false, reason: "gone" };
  if (!response.ok) return { ok: false, reason: response.status };
  const parsed = await response.json().catch(() => null);
  return { ok: true, clips: Array.isArray(parsed?.clips) ? parsed.clips : null };
}

/**
 * Ticks or unticks clips without a full rewrite.
 *
 * Ticking a box is the most common write there is, and sending a thousand cards to change one boolean
 * would make the page's cheapest action its most expensive.
 *
 * Resolves with the server's cards, or null when the collection is gone (a server restart, or the
 * entry aged out) and the caller should push the whole grid instead.
 */
export async function patchSelection(updates, { signal } = {}) {
  try {
    const response = await fetch("/collection", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ updates }),
      signal,
    });
    if (response.status === 404) return null;
    if (!response.ok) return [];
    const body = await response.json();
    return Array.isArray(body.clips) ? body.clips : [];
  } catch {
    return [];
  }
}

/** One update record for a clip. Keyed by link, which is what identifies a clip everywhere else. */
export const selectionUpdate = (clip) => ({ link: clip.link ?? "", selected: clip.selected !== false });

/**
 * Stamps the clips a finished batch wrote onto the grid, and returns the ones it changed.
 *
 * `marks` is the batch's saved list (`{ link, savedAs, savedAt }`, from the download outcome); `clips`
 * is the grid to stamp. Matching is by clip id rather than whole link, because the page and the batch
 * can hold different spellings of the same clip's page — a locale prefix, a `/games/…` path — and a
 * clip that was saved must be recognised as saved whichever spelling arrived.
 *
 * A mark whose clip isn't on the grid is ignored: the grid is whatever the user is looking at, and a
 * clip they've since removed isn't this page's to re-add.
 */
export function markSaved(clips, marks) {
  if (!marks?.length) return [];
  const byKey = new Map();
  for (const mark of marks) {
    const key = clipKey(mark.link);
    if (key && !byKey.has(key)) byKey.set(key, mark);
  }

  const changed = [];
  for (const clip of clips) {
    const mark = byKey.get(clipKey(clip.link));
    if (!mark || clip.savedAs === mark.savedAs) continue;
    clip.savedAs = mark.savedAs;
    clip.savedAt = mark.savedAt;
    changed.push(clip);
  }
  return changed;
}

/**
 * Lays the server's cards over `clips`, and returns the grid to show.
 *
 * Membership and order follow `cards` exactly — a clip the server doesn't list was removed, by this
 * tab or another — but a clip both sides have keeps *its own object*, with its identity intact. That
 * matters because the size pump and the link walk hold references to the clip objects they're working
 * on, and swapping those out for look-alikes would leave a probe writing its answer into an object
 * nothing is displaying any more.
 *
 * Fields are copied rather than the object replaced, with two exceptions, both following the same
 * rule: a value this page has and the server's copy doesn't is kept. That's how a video link
 * resolved a moment before a sibling's write landed survives without re-paying a whole clip page for
 * it, and it's how re-adopting the grid can't drop a "Downloaded" badge the user is already looking
 * at. A download mark the server *does* carry always wins, though — it's the authoritative record,
 * written by the save itself (see `stampSaved` in ../../../src/collection/store.js), so a stale tab
 * re-reading the grid picks up a mark it never learned about rather than keeping its own blank.
 */
export function mergeStoredCards(clips, cards) {
  const known = new Map();
  for (const clip of clips) {
    const key = clipKey(clip.link);
    if (key && !known.has(key)) known.set(key, clip);
  }

  const merged = [];
  for (const card of cards) {
    const fresh = clipFromCard(card);
    const clip = known.get(clipKey(fresh.link));
    if (!clip) {
      merged.push(fresh);
      continue;
    }
    if (fresh.url || !clip.url) clip.url = fresh.url;
    clip.title = fresh.title;
    clip.name = fresh.name;
    clip.game = fresh.game;
    clip.username = fresh.username;
    clip.thumbnail = fresh.thumbnail;
    clip.date = fresh.date;
    clip.sizeBytes = fresh.sizeBytes;
    clip.sizeProbed = fresh.sizeProbed;
    clip.linkFailed = fresh.linkFailed;
    clip.linkFailedAt = fresh.linkFailedAt ?? "";
    clip.selected = fresh.selected;
    if (fresh.savedAs) {
      clip.savedAs = fresh.savedAs;
      clip.savedAt = fresh.savedAt;
    }
    merged.push(clip);
  }

  return merged;
}

/** The stored grid, or null when the grid is empty or the server couldn't be reached. */
export async function loadCollection({ signal } = {}) {
  try {
    const response = await fetch("/collection", { signal });
    if (!response.ok) return null;
    const body = await response.json();
    return Array.isArray(body.clips) ? body.clips : null;
  } catch {
    return null;
  }
}

/** Empties the grid. */
export async function clearStoredCollection({ signal } = {}) {
  try {
    const response = await fetch("/collection", { method: "DELETE", signal });
    return response.ok;
  } catch {
    return false;
  }
}

// ---- When the writes happen ----

// How long a structural change waits before going to the server. A profile scrape adds a page of clips
// at a time, and pushing each page would be a full-grid upload every few seconds; one push per quiet
// gap says the same thing.
const PUSH_DEBOUNCE_MS = 400;
// …but never longer than this. A link walk on a big profile lands answers for minutes, and a debounce alone
// would sit out the whole thing and persist nothing until it ended — so a reload mid-pass would lose
// every link paid for so far. This puts a floor under how much work a reload can cost.
const PUSH_MAX_WAIT_MS = 5_000;
// A write that failed is tried again a few times, then left alone. A server that's refusing the body
// (a collection over its cap) will keep refusing it, and hammering it doesn't help anybody.
const PUSH_MAX_ATTEMPTS = 3;

/** The facts about a clip the server stores, squashed to something comparable. */
const signatureOf = (card) =>
  `${card.url ?? ""}|${card.size ?? 0}|${card.probed === true}|${card.linkFailed === true}|${card.linkFailedAt ?? ""}|${card.selected !== false}|${card.name ?? ""}|${card.savedAs ?? ""}`;

/**
 * The write scheduler for the grid the page is showing.
 *
 * It owns three things the page can't do without: a debounced full-grid push (so a scrape that adds a
 * page at a time uploads once per quiet gap, not once per page), the record of what the server already
 * holds (so the write made during unload can be a patch of a dozen cards rather than a PUT of five
 * thousand), and the retry-and-report behaviour when a write is refused.
 *
 * Collaborators come in as arguments so this can be driven from a test with no page:
 *   `announce`  — tell sibling tabs the grid changed (the tab bridge's `announceCollection`)
 *   `setStatus` — put a sentence in the status line when a write fails
 *   `isLocked`  — true while a save owns the grid, which blocks pushes (see `schedulePush`)
 */
export function createCollectionSync({ announce = () => {}, setStatus = () => {}, isLocked = () => false } = {}) {
  /** When the current run of changes started being deferred. 0 means nothing is waiting. */
  let pendingSince = 0;
  /** True while a stored grid is being painted, so painting it can't trigger a write of its own. */
  let adopting = false;
  let pushTimer = null;
  /** Writes of this grid that have failed in a row, so a refusing server isn't hammered. */
  let pushFailures = 0;

  /**
   * What the server was last told about each clip, as `link -> signature`.
   *
   * The page pushes the whole grid on a debounce, so it always knows what the server has; this is just
   * the cheap way of working out what's changed since. It's what lets the write made during unload be a
   * patch of a dozen cards rather than a PUT of five thousand — and only the small one has any chance
   * of surviving the page going away.
   */
  let pushedCards = new Map();

  /** The clips whose stored card the server doesn't have yet. */
  const unsyncedClips = () =>
    state.clips.filter((clip) => pushedCards.get(clip.link ?? "") !== signatureOf(cardForClip(clip)));

  /**
   * Records what the server now holds, so the next diff only reports what changed after this point.
   *
   * Defaults to the page's own grid, which is right after a write the page just made. It's passed the
   * server's cards after an adoption instead — the page is sometimes deliberately ahead there (a link
   * resolved moments before a sibling's write landed is kept rather than paid for twice), and that
   * difference is exactly what a later patch needs to report.
   */
  function markPushed(cards = state.clips.map(cardForClip)) {
    pushedCards = new Map(cards.map((card) => [card.link ?? "", signatureOf(card)]));
  }

  /**
   * Records that the server now holds exactly these cards.
   *
   * Used after a write instead of `markPushed()`, because a write is a snapshot: the request carried
   * the cards as they were when it left, and the reply lands a round trip later. Recording the *live*
   * grid at that point (what `markPushed()` does) would credit the server with changes that arrived
   * during the await and were never in the request — a size that landed mid-write would be marked
   * saved, then never re-sent, and lost on reload. So the caller builds the cards before the request
   * and hands them here; anything that moved during the round trip keeps its old signature and still
   * shows as unsent.
   *
   * Unlike `markPushed`, this only touches the cards it's given — a patch updated a handful of clips,
   * not the whole grid, so the rest of what the server holds stays as it was recorded.
   */
  function markSent(cards) {
    for (const card of cards) pushedCards.set(card.link ?? "", signatureOf(card));
  }

  function stopPush() {
    if (pushTimer === null) return;
    clearTimeout(pushTimer);
    pushTimer = null;
    pendingSince = 0;
  }

  /**
   * Writes now if a push is waiting, otherwise does nothing.
   *
   * Called just before a save starts: the save locks the grid from here on, so a tick made seconds
   * before pressing Download would otherwise never reach the server.
   */
  function flushPending() {
    if (pushTimer === null) return;
    stopPush();
    pushNow();
  }

  /**
   * Queues a full-grid write.
   *
   * Refused while a save owns the grid: the tiles under a progress bar are the *batch's* work list, not
   * the user's working list, and writing that over their collection would quietly mark every clip in the
   * batch selected (a job's cards carry no selection — the batch *is* what they chose). The batch is
   * already durable as a job, so nothing is lost by leaving the stored collection alone until it ends.
   */
  function schedulePush() {
    if (adopting || isLocked()) return;
    const now = Date.now();
    pendingSince ||= now;

    clearTimeout(pushTimer);
    // A change that arrives while an old one is still waiting normally just resets the clock. Once the
    // wait has outlived PUSH_MAX_WAIT_MS it doesn't: it goes now, so a long stream of changes is written
    // as a stream of snapshots rather than one at the very end.
    const overdue = now - pendingSince >= PUSH_MAX_WAIT_MS;
    pushTimer = setTimeout(
      () => {
        pushTimer = null;
        pendingSince = 0;
        pushNow();
      },
      overdue ? 0 : PUSH_DEBOUNCE_MS,
    );
  }

  async function pushNow({ keepalive = false } = {}) {
    if (isLocked()) return;
    // Snapshot the cards now, before the request. `saveCollection` serialises the same grid on the
    // next line (no await between the two), so these are exactly the cards that go up — and they're
    // what gets recorded as saved, not whatever the grid has become by the time the reply lands.
    const sent = state.clips.map(cardForClip);
    // The reply is deliberately not adopted: this page is the only writer of *this* grid while it's
    // showing it (a sibling's change arrives as an announcement and is re-read whole), and replacing
    // `state.clips` here would swap every clip object out from under the size pump and the link walk,
    // both of which hold references to the ones currently in flight.
    const answer = await saveCollection(state.clips, { keepalive });
    if (answer.ok) {
      pushFailures = 0;
      // A full-grid write replaces the server's whole grid, so the record of what it holds is replaced
      // too — with the cards that were sent, not the live grid (see `markSent` for why the live grid is
      // wrong). Replacing rather than merging also forgets any clip this write dropped, which a merge
      // would wrongly keep as "still on the server".
      markPushed(sent);
      announce();
      // The server kept only the first MAX_CARDS clips and cut the rest off the end. Say so — a
      // collection that quietly stops growing looks like the app is dropping clips at random.
      if (answer.dropped) {
        setStatus(
          `Your collection is over ${MAX_CARDS.toLocaleString("en-US")} clips — the newest ${answer.dropped.toLocaleString("en-US")} weren't saved. Remove some to make room.`,
        );
      }
      return;
    }

    // A collection is a convenience, so a failed write is a message rather than an error state — but
    // it has to be a message. A grid the server refuses (a five-thousand-clip list that outgrew the
    // body cap, say) is otherwise lost on the next reload with nothing on screen to explain it.
    setStatus(
      answer.reason === "unreachable"
        ? "Can't reach the server — your collection isn't saved yet."
        : `The server wouldn't store your collection (HTTP ${answer.reason}) — it may be too large.`
    );

    // Re-arm the write, so a grid that didn't land isn't simply gone until the user happens to tick
    // something. Bounded, because a server refusing the body will keep refusing it.
    if (pushFailures++ < PUSH_MAX_ATTEMPTS) schedulePush();
  }

  /**
   * The last write a page makes before it's gone, in whichever form can still arrive.
   *
   * A request started from `pagehide` is only finished by the browser if it's small — the keepalive
   * budget is 64 KiB per origin, and a big grid is multiples of that — so a full-grid `PUT` from here
   * is a write that's usually dropped. The diff is what makes the last few seconds of work cheap enough
   * to survive: sizes and links are the only things still landing at this point (a tick already went up
   * through `PATCH`), and they touch a handful of clips, not thousands.
   *
   * Membership is the exception. A patch can update and add cards but can never remove one, so a grid
   * that changed shape since the last write has to go up whole — there's no smaller correct answer.
   */
  async function flushOnLeave() {
    const changed = unsyncedClips();
    // A removal is a change the diff can't see: the clip it's about is simply absent from both sides,
    // so nothing's signature differs. Without this, deleting a clip and closing the tab inside the
    // debounce window wrote nothing, and the clip came back on the next load. Comparing membership
    // rather than counts matters too — deleting one clip and adding another keeps the two equal while
    // still leaving a card behind on the server.
    const present = new Set(state.clips.map((clip) => clip.link ?? ""));
    const removed = [...pushedCards.keys()].some((link) => !present.has(link));
    if (!changed.length && !removed) return;

    // A patch can add and update cards but can never remove one, so it's only a correct write when
    // nothing has been removed since the last write. That's a safe read here: a removal made in
    // another tab reaches this page as an announcement, and the re-read that follows both drops the
    // card and records the smaller grid, so this page's view is never behind the server's by a removal.
    if (!removed && changed.length < state.clips.length) {
      // Same snapshot discipline as `pushNow`: build the cards that go up now, and record those, so a
      // clip whose size lands during the round trip isn't credited to a patch that never carried it.
      const sent = changed.map(cardForClip);
      const answer = await patchCards(changed, { keepalive: "auto" });
      if (answer.ok) {
        markSent(sent);
        announce();
        return;
      }
      // A patch the server refused says nothing about the grid fitting either, and retrying the big
      // write from a page that's already unloading is the one thing worth avoiding.
      if (answer.reason !== "gone") return;
    }
    await pushNow({ keepalive: "auto" });
  }

  /**
   * Persists a selection change on its own, without re-sending the grid.
   *
   * A `null` from the server means the collection isn't there any more (a restart, or the entry aged
   * out), so the whole grid goes back up rather than the tick silently vanishing.
   *
   * A tick is a change to the grid like any other, so siblings hear about it too. They can't be told by
   * the patch itself: `PATCH` reaches the server, and the server has no way to speak back to the other
   * tabs. Without the announcement a tick lands everywhere instantly except in the tabs that were
   * already open, which only catch up when they next load.
   */
  async function persistSelection(clips) {
    if (adopting || isLocked()) return;
    const cards = await patchSelection(clips.map(selectionUpdate));
    if (cards === null) {
      schedulePush();
      return;
    }
    // The tick is on the server now, so it must stop counting as an unsent change — otherwise the
    // leave-flush would re-send every clip the user has ticked during the session.
    for (const clip of clips) pushedCards.set(clip.link ?? "", signatureOf(cardForClip(clip)));
    announce();
  }

  return {
    schedulePush,
    stopPush,
    flushPending,
    pushNow,
    flushOnLeave,
    persistSelection,
    markPushed,
    /**
     * Turns the "don't write while painting" guard on or off.
     *
     * The adopt path in main.js wraps its repaint in this, because painting the server's grid over the
     * page is not a change to send back to the server.
     */
    setAdopting: (value) => {
      adopting = value;
    },
  };
}
