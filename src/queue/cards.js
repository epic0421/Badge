// @ts-check

export const MAX_TITLE_CHARS = 500;
export const MAX_URL_CHARS = 2_000;
export const MAX_DATE_CHARS = 64;
export const MAX_FILENAME_CHARS = 300;
export const MAX_FAILURE_CHARS = 200;

/**
 * The ceiling a card carrying real Medal data occupies once serialised.
 *
 * The routes that accept a whole queue derive their body limit from this, so the cap on *cards* and
 * the cap on *bytes* can't drift apart — if they drift the wrong way the store accepts cards the
 * route refuses to receive, and the page loses a queue with nothing to show for it. Measured: a real
 * profile's card is 761 bytes, and the widest a genuine clip produces (a 500-char CJK title at three
 * bytes a character, a signed CDN url, a name at the 255-byte path-component limit, a stamp and a
 * failure mark) is under 2 650. A scripted client can push one past 9 KB by filling every url field,
 * but that isn't what a page sends.
 */
export const MAX_CARD_BYTES = 2_816;

/**
 * Truncates rather than rejects: a title over the cap is a long title, not an attack.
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
 * What `sanitizeCard` produces, and what the queue holds. Declared as a typedef rather than left to
 * inference because the store keeps these in two typed lists, and an inferred anonymous shape can't
 * be named there.
 *
 * `doneId` is the one field the sanitiser never writes: the store mints it when a clip moves to the
 * done list, so a record row is addressable on its own.
 *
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
 * One card, sanitised: the fields a page is allowed to store, each inside its cap, plus the three
 * booleans that describe the clip's *state* rather than its content.
 *
 * Returns null for anything that isn't clip-shaped. A card with neither a `link` nor a `url` is
 * rejected here — it can't be opened, saved or sized, so storing it would only be a tile that does
 * nothing when clicked.
 *
 * @param {unknown} raw
 * @returns {Card | null}
 */
export function sanitizeCard(raw) {
  if (!raw || typeof raw !== "object") return null;
  const card = /** @type {Record<string, any>} */ (raw);
  const link = text(card.link, MAX_URL_CHARS);
  const url = text(card.url, MAX_URL_CHARS);
  if (!link && !url) return null;

  const date =
    typeof card.date === "string" ? (card.date.length > MAX_DATE_CHARS ? null : card.date) : typeof card.date === "number" ? card.date : null;

  return {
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
}
