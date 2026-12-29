// @ts-check

import { clipIdFrom, isUsableVideoUrl, medalPageUrl } from "../../shared/medal-links.js";

/**
 * Convert a Medal date to ISO, or return an empty string for an invalid value.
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
 * Whether a record needs a lazy clip-page lookup.
 *
 * @param {MedalClipRecord} item
 * @returns {boolean}
 */
function isDisguised(item) {
  return item.requireLogin === true || !isUsableVideoUrl(item.contentUrl);
}

/**
 * Convert a Medal record to the app's clip shape.
 *
 * @param {MedalClipRecord} item
 * @returns {{ username: string, title: string, game: string, date: string, url: string, thumbnail: string, link: string, needsUrl?: true }}
 */
export function toClip(item) {
  const disguised = isDisguised(item);
  const share = medalPageUrl(item.contentShareUrl) && clipIdFrom(item.contentShareUrl) ? item.contentShareUrl : "";
  const id = typeof item.contentId === "string" && item.contentId ? item.contentId : "";
  const link = share || (id ? `https://medal.tv/clips/${encodeURIComponent(id)}` : "");
  return {
    username: item.poster?.displayName || "Unknown",
    title: item.contentTitle || "Unknown",
    game: item.category?.categoryName || "Unknown",
    date: isoDate(item.created),
    url: disguised ? "" : item.contentUrl || "",
    thumbnail: item.thumbnailUrl || "",
    link,
    ...(disguised ? { needsUrl: true } : {}),
  };
}
