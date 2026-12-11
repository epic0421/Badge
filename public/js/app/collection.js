// The grid, as the server holds it.
//
// The page used to keep its clip list in web storage and copy it between tabs. It now asks the server
// (see ../../../src/collection/store.js), which means a reload, a duplicated tab, and a tab opened on
// another machine all draw the same grid without any copying — and the page stops being the place a
// clip list can be lost.
//
// Two writes, matching the two things the page actually does: `saveCollection` says "this is the grid"
// and `patchSelection` says "this clip is ticked". There is no merge, and the server refuses to guess
// at one, because a card missing from a write has to mean "removed" — the alternative is a clip that
// silently vanishes from somebody's list.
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

/** Sends the whole grid. Resolves with the cards the server kept, or null when the write failed. */
export async function saveCollection(clips, { signal } = {}) {
  try {
    const response = await fetch("/collection", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ clips: clips.map(cardForClip) }),
      signal,
    });
    if (!response.ok) return null;
    const body = await response.json();
    return Array.isArray(body.clips) ? body.clips : null;
  } catch {
    return null;
  }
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
