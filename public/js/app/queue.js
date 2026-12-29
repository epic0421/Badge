// @ts-check

import { clipFromCard } from "./download.js";
import { fetchWithTimeout, KEEPALIVE_BODY_BUDGET_BYTES } from "../lib/http.js";
import { clipKey } from "../../../shared/medal-links.js";
import { utf8Bytes } from "../../../shared/filename-limit.js";

/** @typedef {import("./state.js").Clip} Clip */

/**
 * One operation on the server's grid, in the form `POST /queue` takes.
 *
 * The page sends four: `add` (cards, and where they land), `remove` (queue tiles by link, record rows
 * by `doneId`), `select` (the ticks) and `clearDone`. An operation names only the fields it changes —
 * that's what lets a tab that's a minute out of date write without undoing anything it hasn't seen.
 *
 * @typedef {object} QueueOp
 * @property {"add" | "remove" | "select" | "clearDone"} op
 * @property {"start" | "end"} [at] Where an `add` lands.
 * @property {Record<string, any>[]} [clips] The cards of an `add`.
 * @property {string[]} [links] Queue tiles of a `remove`.
 * @property {string[]} [doneIds] Record rows of a `remove`.
 * @property {{ link: string, selected: boolean }[]} [updates] The ticks of a `select`.
 */

/**
 * What `POST /queue` answered: either the grid it now holds, or why it refused.
 *
 * `reason` is the string `"unreachable"` when the fetch itself failed and the HTTP status when the
 * server answered and didn't accept the body. Both come back because a caller that has to explain
 * itself treats them differently.
 *
 * @typedef {{ ok: false, reason: string | number } |
 *   { ok: true, clips: Record<string, any>[] | null, done: Record<string, any>[] | null,
 *     added: number, dropped: number, removed: number }}
 *   OpAnswer
 */

/**
 * Converts a page clip to the server card shape. `sizeProbed` and `linkFailed` are retained to avoid
 * repeat CDN/page lookups; save-owned fields and filenames are not sent back.
 */
/** @param {Clip} clip */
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
    ...(clip.linkFailed && clip.linkFailedAt ? { linkFailedAt: clip.linkFailedAt } : {}),
  };
}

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
/**
 * @param {QueueOp} payload
 * @param {{ signal?: AbortSignal, keepalive?: boolean | "auto" }} [options]
 * @returns {Promise<OpAnswer>}
 */
async function sendOp(payload, { signal, keepalive = false } = {}) {
  const body = JSON.stringify(payload);
  const useKeepalive = keepalive === "auto" ? utf8Bytes(body) <= KEEPALIVE_BODY_BUDGET_BYTES : keepalive;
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
 * @param {Map<string, Clip[]>} map
 * @param {Clip} clip
 */
function bucketByClipKey(map, clip) {
  const key = clipKey(clip.link);
  if (!key) return;
  if (!map.has(key)) map.set(key, []);
  map.get(key)?.push(clip);
}

/**
 * @param {Map<string, Clip[]>} map
 * @param {string} key
 * @param {Set<Clip>} claimed
 * @returns {Clip | null}
 */
function takeUnclaimed(map, key, claimed) {
  const list = map.get(key);
  if (!list) return null;
  for (const clip of list) {
    if (!claimed.has(clip)) {
      claimed.add(clip);
      return clip;
    }
  }
  return null;
}

/**
 * Merges server lists into page objects without replacing shared card identities. Queue cards match
 * by clip key; done rows prefer doneId, with one-object-per-card matching for repeated rows.
 * Server-owned URL/save/failure fields replace local values; in-flight resolutions arrive later.
 */
/**
 * @param {Clip[]} queue The page's queue.
 * @param {Clip[]} done The page's done list.
 * @param {{ clips?: any[], done?: any[] } | null} cards What the server answered with.
 * @returns {{ clips: Clip[], done: Clip[] }}
 */
export function mergeStoredLists(queue, done, cards) {
  /** @type {Map<string, Clip[]>} */
  const queued = new Map();
  /** @type {Map<string, Clip[]>} */
  const recorded = new Map();
  /** @type {Map<string, Clip>} */
  const byDoneId = new Map();
  for (const clip of queue) bucketByClipKey(queued, clip);
  for (const clip of done) {
    bucketByClipKey(recorded, clip);
    if (clip.doneId) byDoneId.set(clip.doneId, clip);
  }

  const claimed = new Set();

  const adopt = (/** @type {Clip} */ clip, /** @type {Clip} */ fresh, /** @type {string} */ doneId) => {
    clip.url = fresh.url;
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
    const clip = (key && (takeUnclaimed(queued, key, claimed) ?? takeUnclaimed(recorded, key, claimed))) || null;
    return clip ? adopt(clip, fresh, "") : fresh;
  });

  const mergedDone = (Array.isArray(cards?.done) ? cards.done : []).map((card) => {
    const fresh = clipFromCard(card);
    const key = clipKey(fresh.link);
    const byId = card.doneId ? byDoneId.get(card.doneId) : null;
    const clip = (byId && !claimed.has(byId) && (claimed.add(byId), byId)) || takeUnclaimed(recorded, key, claimed) || takeUnclaimed(queued, key, claimed) || null;
    return clip ? adopt(clip, fresh, fresh.doneId ?? "") : fresh;
  });

  return { clips, done: mergedDone };
}

/**
 * Adopts saved rows during a running batch without replacing the queue or its card objects.
 * Matching preserves repeated done rows and existing objects; only server-owned save/failure fields
 * are copied, while locally probed sizes remain unchanged.
 */
/**
 * @param {Clip[]} queue The page's queue.
 * @param {Clip[]} done The page's done list.
 * @param {any[]} cards The saved cards from the running job's snapshot.
 * @returns {{ clips: Clip[], done: Clip[] }}
 */
export function mergeSavedLists(queue, done, cards) {
  const saved = Array.isArray(cards) ? cards : [];
  /** @type {Map<string, Clip[]>} */
  const recorded = new Map();
  /** @type {Map<string, Clip[]>} */
  const queued = new Map();
  /** @type {Map<string, Clip>} */
  const byDoneId = new Map();
  for (const clip of done) {
    bucketByClipKey(recorded, clip);
    if (clip.doneId) byDoneId.set(clip.doneId, clip);
  }
  for (const clip of queue) bucketByClipKey(queued, clip);
  const inQueue = new Set(queue);

  const claimed = new Set();
  const movedFromQueue = new Set();

  const merged = [];
  for (const card of saved) {
    const key = clipKey(card.link);
    const byId = card.doneId ? byDoneId.get(card.doneId) : null;
    const clip = (byId && !claimed.has(byId) && (claimed.add(byId), byId)) || takeUnclaimed(recorded, key, claimed) || takeUnclaimed(queued, key, claimed) || null;
    if (!clip) {
      merged.push(clipFromCard(card));
      continue;
    }
    if (inQueue.has(clip)) movedFromQueue.add(clip);
    clip.savedAs = card.savedAs ?? "";
    clip.savedAt = card.savedAt ?? "";
    clip.doneId = card.doneId ?? "";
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
/** @param {{ signal?: AbortSignal, timeoutMs?: number }} [options] @returns {Promise<{ clips: any[], done: any[] } | null>} */
export async function loadQueue({ signal, timeoutMs = 0 } = {}) {
  try {
    const response = await fetchWithTimeout(fetch, "/queue", { signal }, timeoutMs);
    if (!response?.ok) return null;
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
/** @param {{ signal?: AbortSignal }} [options] @returns {Promise<boolean>} */
export async function clearStoredQueue({ signal } = {}) {
  try {
    const response = await fetch("/queue", { method: "DELETE", signal });
    return response.ok;
  } catch {
    return false;
  }
}


const WRITE_MAX_ATTEMPTS = 3;
const WRITE_RETRY_MS = 400;
/** One update record for a clip. Keyed by link, which is what identifies a clip everywhere else. */
export const selectionUpdate = (/** @type {Clip} */ clip) => ({ link: clip.link ?? "", selected: clip.selected !== false });

/**
 * Schedules ordered grid writes and retries/refusal reporting. Collaborators announce tab changes,
 * report status/cap notices, and indicate whether a save locks membership writes.
 *
 * @param {{
 *   announce?: () => void,
 *   setStatus?: (message: string) => void,
 *   setCapNotice?: (dropped: number) => void,
 *   isLocked?: () => boolean,
 * }} [options]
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
  /** @type {QueueOp[]} */
  let owed = [];
  /** @type {ReturnType<typeof setTimeout> | null} */
  let owedTimer = null;
  /** Drains in flight, so two callers can't both start on the front of the queue. */
  let sending = false;
  /** The drain currently running, so `flushPending` can wait for it too. */
  /** @type {Promise<void> | null} */
  let draining = null;
  /** Failed drains in a row, so a refusing server isn't hammered. */
  let attempts = 0;
  /** Invalidates queue reads that overlap a local mutation or an in-flight drain. */
  let writeGeneration = 0;

  const describe = (/** @type {string | number} */ reason) =>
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
   * retaining it costs nothing: nothing is retried until the next write or a page going away.
   */
  function drain() {
    draining ??= runDrain().finally(() => {
      draining = null;
    });
    return draining;
  }

  async function runDrain() {
    sending = true;
    let changed = false;
    try {
      while (owed.length) {
        const op = owed[0];
        const answer = await sendOp(op);
        if (!answer.ok) {
          if (++attempts < WRITE_MAX_ATTEMPTS) armOwed(WRITE_RETRY_MS);
          else {
            attempts = 0;
            setStatus(describe(answer.reason));
          }
          return;
        }
        if (owed[0] === op) owed.shift();
        attempts = 0;
        changed = true;
        if (op.op === "add" && answer.dropped) setCapNotice(answer.dropped);
      }
    } finally {
      sending = false;
      writeGeneration += 1;
      // Announce after the drain is fully settled, so a sibling can adopt without seeing a
      // half-written queue or skipping its read because this drain is still active.
      if (changed) announce();
    }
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
  /** @param {QueueOp} op */
  function send(op) {
    if (isLocked()) return;
    writeGeneration += 1;
    owed.push(op);
    if (attempts > 0) return armOwed(WRITE_RETRY_MS);
    if (!sending) void drain();
  }

  /**
   * Puts clips on the server's grid.
   *
   * `at` is "start" (a clip the user just asked for belongs with the newest ones) or "end" (below
   * what's showing). The server dedupes by clip, so a page that re-runs a fetch can't produce a
   * second tile.
   */
  /** @param {Clip[]} clips @param {"start" | "end"} [at] */
  const addClips = (clips, at = "end") => {
    if (!clips.length) return;
    send({ op: "add", at, clips: clips.map(cardForClip) });
  };

  /**
   * Takes one clip off the grid.
   *
   * A queue tile is named by its link; a record row by its `doneId`, because the same clip can hold
   * several rows and the X the user pressed is on one of them. The two handles are mutually exclusive
   * on a given object — a queue tile carries no `doneId` — so this picks the right one from the clip.
   */
  /** @param {Clip | null | undefined} clip */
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
   * than a queue of them — and one request is one thing that can fail. Queue tiles go in `links`,
   * record rows in `doneIds`; a set that's all one kind sends the other half empty.
   */
  /** @param {(Clip | null | undefined)[]} clips */
  const removeClips = (clips) => {
    const links = [...new Set(clips.filter((clip) => !clip?.doneId).map((clip) => clip?.link ?? "").filter((link) => link !== ""))];
    const doneIds = [...new Set(clips.map((clip) => clip?.doneId ?? "").filter((doneId) => doneId !== ""))];
    if (links.length || doneIds.length) send({ op: "remove", links, doneIds });
  };

  /**
   * Persists a selection change on its own, without re-sending anything else.
   *
   * A tick is a change to the grid like any other, so siblings hear about it too. They can't be told
   * by the request itself: the write reaches the server, and the server has no way to speak back to
   * the other tabs.
   */
  /** @param {Clip[]} clips */
  const persistSelection = (clips) => {
    if (clips.length) send({ op: "select", updates: clips.map(selectionUpdate) });
  };

  /**
   * Puts a saved clip back on the queue — the whole of "Download again".
   *
   * It's an `add`, not a move: the server seeds a fresh queue card from the record's copy (so the
   * resolved url and measured size aren't re-paid for) and leaves the clip's done row exactly where it
   * was. The row is a record of a save that already happened, and asking for another copy says nothing
   * about it. If the clip is already queued, the add dedupes and nothing changes.
   *
   * It goes through the same ordered queue as any other add or remove, which matters here in a way it
   * doesn't for a tick: a "Download again" and a later remove of the same clip have to reach the server
   * that way round, or the clip the user just took off the list comes back.
   */
  /** @param {Clip | null | undefined} clip */
  const downloadAgain = (clip) => {
    const link = clip?.link ?? "";
    if (!clip || !link) return;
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

  /**
   * Writes now whatever is waiting, otherwise does nothing.
   *
   * Called just before a save starts: the save locks the grid from here on, so a clip added or a tick
   * made seconds before pressing Download would otherwise never reach the server. Returns whether
   * every pending write landed, so the caller can refuse to start a batch over a stale grid.
   */
  async function flushPending() {
    await drainNow();
    return owed.length === 0;
  }

  /** Forgets everything waiting. Called by "Clear queue", so a queued add can't resurrect it. */
  function stopPending() {
    writeGeneration += 1;
    if (owedTimer !== null) {
      clearTimeout(owedTimer);
      owedTimer = null;
    }
    owed = [];
    attempts = 0;
  }

  /**
   * The last writes a page makes before it's gone, in whichever form can still arrive.
   *
   * `keepalive: "auto"` asks for the flag on any body that fits and leaves it off on one that doesn't,
   * because a request over the 64 KiB keepalive budget is guaranteed to be dropped.
   */
  async function flushOnLeave() {
    if (owedTimer !== null) {
      clearTimeout(owedTimer);
      owedTimer = null;
    }
    // Do not let leave-time writes overtake an operation already on the wire. If that request is
    // dropped by unloading, the drain leaves it owed and the keepalive pass below retries it in order.
    if (draining) await draining;
    if (owedTimer !== null) {
      clearTimeout(owedTimer);
      owedTimer = null;
    }
    const leaving = [...owed];
    owed = [];
    for (const op of leaving) await sendOp(op, { keepalive: "auto" });
  }

  return {
    addClips,
    removeClip,
    removeClips,
    downloadAgain,
    clearDone,
    persistSelection,
    flushPending,
    flushOnLeave,
    stopPending,
    generation: () => writeGeneration,
    hasPendingWrites: () => owed.length > 0 || sending,
  };
}
