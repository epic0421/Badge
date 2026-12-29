// @ts-check

import { isUsableVideoUrl } from "../../shared/medal-links.js";

export const MAX_TITLE_CHARS = 500;
export const MAX_URL_CHARS = 2_000;
export const MAX_DATE_CHARS = 64;
export const MAX_FILENAME_CHARS = 300;
export const MAX_FAILURE_CHARS = 200;

/** Maximum serialized card size used to derive route body limits. */
export const MAX_CARD_BYTES = 2_816;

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
  const link = text(card.link, MAX_URL_CHARS);
  const rawUrl = text(card.url, MAX_URL_CHARS);
  const url = isUsableVideoUrl(rawUrl) ? rawUrl : "";
  if (!link && !url) return null;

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
    size: Number.isFinite(card.size) && card.size > 0 ? Math.floor(card.size) : 0,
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
  const target = /** @type {Record<string, any>} */ (clean);
  const optional = /** @type {string[]} */ ([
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
  ]);
  while (Buffer.byteLength(JSON.stringify(clean)) > MAX_CARD_BYTES) {
    const field = optional
      .filter((name) => typeof target[name] === "string" && target[name].length > 0)
      .sort((a, b) => target[b].length - target[a].length)[0];
    if (!field) return null;
    target[field] = target[field].slice(0, Math.floor(target[field].length / 2));
  }
  return clean;
}
