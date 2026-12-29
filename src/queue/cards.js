// @ts-check

import { isUsableVideoUrl, medalPageUrl } from "../../shared/medal-links.js";
import { isValidSize } from "../../shared/queue-limit.js";

export const MAX_TITLE_CHARS = 500;
export const MAX_URL_CHARS = 2_000;
export const MAX_DATE_CHARS = 64;
export const MAX_FILENAME_CHARS = 300;
export const MAX_FAILURE_CHARS = 200;

/** Maximum serialized card size used to derive route body limits. */
export const MAX_CARD_BYTES = 2_816;

const OPTIONAL_FIELDS = [
  "title",
  "game",
  "username",
  "thumbnail",
  "date",
  "linkFailedAt",
  "savedAs",
  "savedAt",
  "failedAt",
  "failedMessage",
];

/**
 * Trim optional metadata until a card fits its serialized byte budget.
 * Returns false when the essential fields alone cannot fit.
 *
 * @param {Record<string, any>} card
 * @returns {boolean}
 */
export function fitCard(card) {
  while (Buffer.byteLength(JSON.stringify(card)) > MAX_CARD_BYTES) {
    const field = OPTIONAL_FIELDS
      .filter((name) => typeof card[name] === "string" && card[name].length > 0)
      .sort((a, b) => card[b].length - card[a].length)[0];
    if (!field) return false;
    card[field] = card[field].slice(0, Math.floor(card[field].length / 2));
  }
  return true;
}

/**
 * Truncate text to a maximum length.
 *
 * @param {unknown} value
 * @param {number} max
 * @returns {string}
 */
export function text(value, max) {
  if (typeof value !== "string") return "";
  return value.length > max ? value.slice(0, max) : value;
}

/**
 * @typedef {{
 *   title: string,
 *   game: string,
 *   username: string,
 *   thumbnail: string,
 *   link: string,
 *   url: string,
 *   date: string | number | null,
 *   size: number,
 *   selected: boolean,
 *   probed: boolean,
 *   linkFailed: boolean,
 *   linkFailedAt: string,
 *   savedAs: string,
 *   savedAt: string,
 *   failed: boolean,
 *   failedAt: string,
 *   failedMessage: string,
 *   doneId?: string,
 * }} Card
 */

/**
 * Sanitize a card and enforce field limits.
 *
 * @param {unknown} raw
 * @returns {Card | null}
 */
export function sanitizeCard(raw) {
  if (!raw || typeof raw !== "object") return null;
  const card = /** @type {Record<string, any>} */ (raw);
  const rawLink = text(card.link, MAX_URL_CHARS);
  const link = !rawLink || medalPageUrl(rawLink) ? rawLink : "";
  const rawUrl = text(card.url, MAX_URL_CHARS);
  const url = isUsableVideoUrl(rawUrl) ? rawUrl : "";
  // Every stored card needs a Medal page link. URL-only cards cannot be downloaded through the
  // link-based API and would also make generation-safe bookkeeping ambiguous.
  if (!link) return null;

  const date =
    typeof card.date === "string" ? (card.date.length > MAX_DATE_CHARS ? null : card.date) : typeof card.date === "number" ? card.date : null;

  const clean = {
    title: text(card.title, MAX_TITLE_CHARS),
    game: text(card.game, 100),
    username: text(card.username, 100),
    thumbnail: text(card.thumbnail, MAX_URL_CHARS),
    link,
    url,
    date,
    size: isValidSize(card.size) ? card.size : 0,
    selected: card.selected !== false,
    probed: card.probed === true,
    linkFailed: card.linkFailed === true,
    linkFailedAt: text(card.linkFailedAt, MAX_DATE_CHARS),
    savedAs: text(card.savedAs, MAX_FILENAME_CHARS),
    savedAt: text(card.savedAt, MAX_DATE_CHARS),
    failed: card.failed === true,
    failedAt: text(card.failedAt, MAX_DATE_CHARS),
    failedMessage: text(card.failedMessage, MAX_FAILURE_CHARS),
  };

  // Character caps do not bound JSON's escaped representation: a control character becomes six
  // bytes on the wire. Trim optional metadata until the actual serialized card fits, and reject a
  // card whose essential link/url fields cannot fit rather than exceeding the route's body budget.
  return fitCard(clean) ? clean : null;
}
