// @ts-check
// The card: the one shape a clip takes when the server hands it back to a page.
//
// Two places produce cards: a save job echoes its work list so a tab that joined mid-batch can draw
// the tiles the progress bar is counting (`cardFor` in ../jobs/download-jobs.js), and the store keeps
// the cards a page sent it (`./store.js`). Same shape, so the field list and its limits live here.
//
// The fields are listed rather than spread from whatever arrived. Everything here goes back out to a
// page, which renders clip text with `textContent` and urls through `thumbnailUrl`/`medalPageUrl` — a
// hostile value can't execute, but it still shouldn't come back in unlimited quantity.

export const MAX_TITLE_CHARS = 500;
export const MAX_URL_CHARS = 2_000;
// A date is echoed as it arrived, so it needs a cap of its own or it's the one field a client can
// grow without limit. Any real value is a 24-character ISO string.
export const MAX_DATE_CHARS = 64;
// A saved file's name. The writer bounds it well under this (a path component is at most 255 bytes),
// so this is the cap that stops a scripted client stuffing the field, not a real limit.
export const MAX_FILENAME_CHARS = 300;
// One line of a failure, shown on the card. Long enough for any sentence the server writes about a
// clip, short enough that a card can show it without the tile growing.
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
  // Every property below is read through `text`/comparisons that check the type at runtime, which is
  // the whole point of this function — so the shape stays open here rather than being asserted.
  const card = /** @type {Record<string, any>} */ (raw);
  const link = text(card.link, MAX_URL_CHARS);
  const url = text(card.url, MAX_URL_CHARS);
  if (!link && !url) return null;

  // Echoed as it arrived: the page sends an ISO string and renders it through `new Date()`, so
  // narrowing this to a number would blank every date on a restored card.
  const date =
    typeof card.date === "string" ? (card.date.length > MAX_DATE_CHARS ? null : card.date) : typeof card.date === "number" ? card.date : null;

  return {
    title: text(card.title, MAX_TITLE_CHARS),
    game: text(card.game, 100),
    username: text(card.username, 100),
    thumbnail: text(card.thumbnail, MAX_URL_CHARS),
    link,
    // The signed CDN link. It's the user's own clips and the user's own tabs that receive it, and
    // without it a page that comes back can't re-probe sizes for clips it never saw.
    url,
    date,
    size: Number.isFinite(card.size) && card.size > 0 ? Math.floor(card.size) : 0,
    // Whether the clip is in the next save. Absent means selected: a save job's work list is by
    // definition the clips the user chose, and those cards carry no `selected` field at all.
    selected: card.selected !== false,
    // True once the size is final — probed, or closed out as unknowable. Without it a restored grid
    // keeps a "still counting" plus sign forever, because the page deliberately doesn't re-probe a
    // card that already has a size.
    probed: card.probed === true,
    // True when Medal refused this clip's link, so a reload doesn't chase it again.
    linkFailed: card.linkFailed === true,
    // When that refusal was last paid for. A refusal costs a whole clip page, so it's worth more
    // than a boolean: it's what lets a walk leave a refused clip alone for a while without giving up
    // on it forever. Absent on a card that has never been refused.
    linkFailedAt: text(card.linkFailedAt, MAX_DATE_CHARS),
    // The file this clip was last saved as, and when. Only present on a card in the done list: a clip
    // leaves the queue the moment its file lands, and `savedAs` is the name the server actually wrote
    // (it de-dups collisions with `_2`), so it can't be re-derived from the page's template.
    savedAs: text(card.savedAs, MAX_FILENAME_CHARS),
    savedAt: text(card.savedAt, MAX_DATE_CHARS),
    // True when the last batch to try this clip couldn't write it. A failed clip stays in the queue —
    // "retry" is pressing Download again — so the *fact* has to sit on the card or the page has
    // nothing to mark it with after a reload, and a second tab has nothing at all.
    failed: card.failed === true,
    // The time says the mark isn't from last week's attempt; the message is the one thing about a
    // failure a user can act on ("no downloadable link" and "the CDN hung" want different answers).
    failedAt: text(card.failedAt, MAX_DATE_CHARS),
    failedMessage: text(card.failedMessage, MAX_FAILURE_CHARS),
  };
}
