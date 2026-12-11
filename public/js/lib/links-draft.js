// @ts-check
// The links box's text, kept across a reload or a second tab.

// What was pasted is the user's own typing, and nothing on the server can be re-derived from it: the
// grid comes back from the server, but the box that produced it does not. So the box is stored, the
// way the filename template and the "skip downloaded" preference are.
//
// It's a draft, not a queue — fetching never clears it, so a reload leaves the same text the user
// left there, and pressing Fetch again re-runs the same paste (the known-clip filter makes that
// cheap). Only "Clear" empties it.

const DRAFT_KEY = "badge.linksDraft";

// A paste of a few thousand links is a real thing, so the ceiling is generous; it exists only so a
// megabyte of accidental text can't fill the origin's storage quota. Past it the box keeps its text
// for this session and simply isn't remembered.
export const MAX_DRAFT_CHARS = 1_000_000;

/**
 * The remembered text; "" when there's nothing stored, or storage can't be read.
 *
 * @param {{ getItem: (key: string) => unknown }} storage
 * @returns {string}
 */
export function loadLinksDraft(storage = globalThis.localStorage) {
  try {
    const value = storage.getItem(DRAFT_KEY);
    return typeof value === "string" ? value : "";
  } catch {
    return ""; // private mode or a disabled storage: an empty box is the right fallback
  }
}

/**
 * Remembers `text`.
 *
 * Returns whether it was stored, so a caller that cares (a test, mostly) can tell a refusal from a
 * success. A throw is swallowed for the same reason the other preferences swallow one: the box still
 * holds the text, and losing only the memory of it isn't worth failing the keystroke over.
 *
 * @param {unknown} text
 * @param {{ setItem: (key: string, value: string) => void }} storage
 * @returns {boolean}
 */
export function saveLinksDraft(text, storage = globalThis.localStorage) {
  const value = String(text ?? "");
  if (value.length > MAX_DRAFT_CHARS) return false;
  try {
    storage.setItem(DRAFT_KEY, value);
    return true;
  } catch {
    return false;
  }
}
