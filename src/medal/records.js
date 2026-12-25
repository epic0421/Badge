// @ts-check

import { isStandInUrl } from "../../shared/medal-links.js";

/**
 * Medal's `created` as an ISO string, or "" when it isn't a date at all.
 *
 * `new Date(x).toISOString()` throws `RangeError` for any truthy value it can't parse — a timestamp
 * sent as a string ("1700000000"), a date out of range, or a plain non-date — and that throw is not
 * a cost worth paying for one bad record. It escapes through `onPage` in ../profile.js, which sits
 * outside the walk's error handling, so a single unparseable `created` discards every clip the walk
 * has already paid for and reports it as "Couldn't reach Medal". A clip with no readable date is one
 * clip with no date; the name falls back to the date placeholder and the save still happens.
 *
 * @param {unknown} value
 * @returns {string}
 */
export function isoDate(value) {
  if (value == null || value === "") return "";
  const date = new Date(/** @type {any} */ (value));
  return Number.isNaN(date.getTime()) ? "" : date.toISOString();
}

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
    date: isoDate(item.created),
    url: disguised ? "" : item.contentUrl || "",
    thumbnail: item.thumbnailUrl || "",
    link: item.contentShareUrl || `https://medal.tv/clips/${encodeURIComponent(item.contentId ?? "")}`,
    ...(disguised ? { needsUrl: true } : {}),
  };
}
