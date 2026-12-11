// The grid, as the server holds it.
//
// The page used to keep its clip list in web storage and copy it between tabs. It now asks the server
// (see ../../../src/collection/store.js), which means a reload, a duplicated tab, and a tab opened
// hours later all draw the same grid without any copying — and the page stops being the place a clip
// list can be lost.
//
// The grid belongs to a *browser*, not a machine: the server keys it to the cookie in
// ../../../src/collection/identity.js, so a second browser reaching the same server gets its own
// empty grid rather than inheriting somebody else's.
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
// failed read means "nothing stored", and a failed write is reported to the caller as `false` so it can
// decide whether to say anything.

import { makeFilename } from "../lib/filename.js";

/**
 * The card form of a clip: what the server stores, and what `clipFromCard` in ../app/download.js
 * turns back into a clip.
 *
 * `sizeProbed` and `linkFailed` are sent because they're the two facts a page can't cheaply rediscover.
 * Sizes cost a CDN round trip each, and a disguised clip's link costs a whole clip page — so a reload
 * that lost them would re-pay for both, and (before this) showed a "still counting" plus sign over
 * sizes it already had.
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
  return { ok: true, clips: Array.isArray(parsed?.clips) ? parsed.clips : null };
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

/** The stored grid, or null when this browser has nothing stored or the server couldn't be reached. */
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

/** Empties this browser's collection. */
export async function clearStoredCollection({ signal } = {}) {
  try {
    const response = await fetch("/collection", { method: "DELETE", signal });
    return response.ok;
  } catch {
    return false;
  }
}
