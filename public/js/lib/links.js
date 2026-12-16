// @ts-check
// Cleaning up whatever the user pasted into the box.
//
// The rules for what counts as a clip link vs a profile link live in shared/medal-links.js,
// which the server imports too — the browser decides which links are profiles, and the server
// re-parses the link it's handed to find the profile name, so the two ends have to agree.

// Relative, not the "@shared/" import-map specifier: this module is loaded directly by `node --test`.
import { clipKey, looksLikeMedalLink, profileNameFrom, separateMedalLinks, stripTracking } from "../../../shared/medal-links.js";

/**
 * Split pasted text into unique medal links (and anything that isn't). Handles links run
 * together: "…/clips/1https://medal.tv/clips/2" is two links, not one broken one.
 *
 * @param {unknown} text
 * @returns {{ profiles: string[], clips: string[], invalid: string[] }}
 */
export function parseLinks(text) {
  const separated = separateMedalLinks(text);

  /** @type {Set<string>} */
  const seen = new Set();
  /** @type {string[]} */
  const profiles = [];
  /** @type {string[]} */
  const clips = [];
  /** @type {string[]} */
  const invalid = [];

  for (const rawLine of separated.split("\n")) {
    const line = rawLine.trim().replace(/[",\s]*$/, "");
    if (!line) continue;

    if (!/^https:\/\/medal\.tv\/./.test(line)) {
      invalid.push(line);
      continue;
    }

    // Keyed by name, so "/u/exampleuser" and "/en/u/exampleuser" count as the same profile.
    const name = profileNameFrom(line);
    const key = name ? `profile:${name.toLowerCase()}` : clipKey(line);
    if (seen.has(key)) continue; // duplicate
    seen.add(key);

    (name ? profiles : clips).push(stripTracking(line));
  }

  return { profiles, clips, invalid };
}

/**
 * The box's text with the share cruft taken off each Medal link, for when "Add to queue" is pressed.
 *
 * A link copied out of Medal's share button carries a `?invite=…` (or `?utm_source=…`, a `#t=`) that
 * does nothing for us — the clip is known by the id in its path — but that a user then stares at in the
 * box. The queue card is already stored without it (the server canonicalizes before it fetches), so
 * leaving the noise in the box made the two disagree: the box showed the invite, the queue didn't.
 *
 * Only the query and fragment come off, and only off lines that were meant to be Medal links; the path
 * is kept exactly as typed, and a line that isn't a Medal link is left alone so a half-typed or
 * mistyped line survives a Fetch press untouched. Blank lines and order are preserved — this tidies the
 * links, it doesn't re-sort or de-duplicate the paste, which is `parseLinks`' job when the job is built.
 *
 * The outer whitespace is trimmed too, which is what the box did before this grew the link cleanup: a
 * paste pulled out of a chat log arrives with blank lines at each end, and those show as empty rows.
 */
/** @param {unknown} text @returns {string} */
export function normalizeLinks(text) {
  return String(text)
    .split("\n")
    .map((line) => {
      const trimmed = line.trim();
      return looksLikeMedalLink(trimmed) ? stripTracking(trimmed) : line;
    })
    .join("\n")
    .trim();
}
