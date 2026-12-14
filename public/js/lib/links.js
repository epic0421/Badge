// @ts-check
// Cleaning up whatever the user pasted into the box.
//
// The rules for what counts as a clip link vs a profile link live in shared/medal-links.js,
// which the server imports too — the browser decides which links are profiles, and the server
// re-parses the link it's handed to find the profile name, so the two ends have to agree.

// Relative, not the "@shared/" import-map specifier: this module is loaded directly by `node --test`.
import { clipKey, profileNameFrom, separateMedalLinks, stripTracking } from "../../../shared/medal-links.js";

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
