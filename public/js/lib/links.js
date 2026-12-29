// @ts-check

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

    const name = profileNameFrom(line);
    const key = name ? `profile:${name.toLowerCase()}` : clipKey(line);
    if (seen.has(key)) continue;
    seen.add(key);

    (name ? profiles : clips).push(stripTracking(line));
  }

  return { profiles, clips, invalid };
}

/**
 * Trims outer whitespace and removes query/fragment tracking from Medal links in the links box.
 * Non-Medal lines, blank lines, paths, and ordering are preserved; parsing/deduplication happens later.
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
