// @ts-check
// Turning Medal's clip records into the shape the rest of the app uses.
//
// The profile feed, the search endpoint and the single-content endpoint all hand back the same
// record shape, so the field rename into our clip shape lives here — a clip looks the same
// whichever way it arrived. The awkward case is a clip Medal is pretending is private: its real
// file costs a whole page to obtain (see ./clip-url.js for why), so it's marked `needsUrl` and
// left for the link job rather than paid for during the read.

import { isStandInUrl } from "../../shared/medal-links.js";

// How many disguised clips to chase at once. Every one of them costs a full clip page (~285 KB),
// and Medal rate-limits that page hard, so this is deliberately lower than the parallelism the
// clip-list walks use. Past ~12 the extra workers mostly earn 429s and sit out the 10s window
// they were told to wait for, which is slower than asking fewer at a time.
//
// Exported because the fetch job (../jobs/add-jobs.js) walks the same pages and has to share the
// one number: two walkers each at twelve would be twenty-four against a limit that allows seven.
export const MAX_PARALLEL_URL_LOOKUPS = 12;

/**
 * The bits of a Medal clip record this module reads. Deliberately loose: the API sends far more, and
 * naming only what's read means a field Medal drops or renames shows up here rather than at some
 * distant call site.
 *
 * @typedef {object} MedalClipRecord
 * @property {string} [contentId]
 * @property {string} [contentTitle]
 * @property {string} [contentUrl]
 * @property {string} [contentShareUrl]
 * @property {string} [thumbnailUrl]
 * @property {number} [created]
 * @property {boolean} [requireLogin]
 * @property {{ displayName?: string }} [poster]
 * @property {{ categoryName?: string }} [category]
 */

/**
 * True for a clip Medal is pretending is private: it flags the record `requireLogin` and puts
 * a stand-in of its own branding in `contentUrl` (see `isStandInUrl`). The clip is still
 * public — it just takes an extra request to find the real file, which ./clip-url.js does.
 *
 * @param {MedalClipRecord} item
 * @returns {boolean}
 */
function isDisguised(item) {
  return item.requireLogin === true || isStandInUrl(item.contentUrl);
}

/**
 * One API clip record -> the shape the rest of the app uses for a clip.
 *
 * A disguised clip comes back with an empty `url` and `needsUrl: true`: its real file costs a
 * whole clip page to obtain, so it isn't worth paying for up front — the fetch job asks for it
 * lazily (see ../jobs/add-jobs.js) and only for the clips it's actually going to show or save.
 *
 * @param {MedalClipRecord} item
 * @returns {{ username: string, title: string, game: string, date: string, url: string, thumbnail: string, link: string, needsUrl?: true }}
 */
export function toClip(item) {
  const disguised = isDisguised(item);
  return {
    username: item.poster?.displayName || "Unknown",
    title: item.contentTitle || "Unknown",
    game: item.category?.categoryName || "Unknown",
    date: item.created ? new Date(item.created).toISOString() : "",
    url: disguised ? "" : item.contentUrl || "",
    thumbnail: item.thumbnailUrl || "",
    // The share link is what the browser keys dedup and its "open on Medal" link on, and it's
    // absent on exactly the clips we now keep, so fall back to the canonical clip page.
    link: item.contentShareUrl || `https://medal.tv/clips/${encodeURIComponent(item.contentId ?? "")}`,
    ...(disguised ? { needsUrl: true } : {}),
  };
}
