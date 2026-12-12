// The card: the one shape a clip takes when the server hands it back to a page.
//
// Two places produce cards. A save job echoes its work list so a tab that joined mid-batch can draw
// the tiles the progress bar is counting (`cardFor` in ../jobs/download-jobs.js); a saved collection
// stores the cards a page sent it (`./store.js`). Both are the same thing — enough of a clip to
// paint a card — so the field list and its limits live here rather than being written twice.
//
// The fields are listed rather than spread from whatever arrived, on purpose. Everything here goes
// back out to a page, and a page renders clip text with `textContent` and clip urls through
// `thumbnailUrl`/`medalPageUrl` — so a hostile value can't execute, but it still shouldn't be echoed
// back in unlimited quantity or under names the page never asked for.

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
 * The routes that accept a whole collection derive their body limit from this, so the cap on *cards*
 * and the cap on *bytes* can't drift apart — and if they drift the wrong way, the store is accepting
 * cards the route refuses to receive, which a queue the page loses with nothing to show for it.
 * Measured: a card from a real profile is 761 bytes, and the widest one a genuine clip can produce —
 * a 500-character CJK title (three bytes a character on the wire) beside a signed CDN url, a saved
 * file name at the 255-byte path-component limit, a saved-at stamp, and a failure mark with its
 * message — is under 2 650. A scripted client can push a card past 9 KB by filling every url field,
 * but that isn't what a page sends, and the routes are entitled to refuse it.
 */
export const MAX_CARD_BYTES = 2_816;

/** Truncates rather than rejects: a title over the cap is a long title, not an attack. */
export function text(value, max) {
  if (typeof value !== "string") return "";
  return value.length > max ? value.slice(0, max) : value;
}

/**
 * One card, sanitised: the fields a page is allowed to store, each inside its cap, plus the three
 * booleans that describe the clip's *state* rather than its content.
 *
 * Returns null for anything that isn't clip-shaped. A card with neither a `link` nor a `url` is
 * rejected here — it can't be opened, saved or sized, so storing it would only be a tile that does
 * nothing when clicked.
 */
export function sanitizeCard(raw) {
  if (!raw || typeof raw !== "object") return null;
  const link = text(raw.link, MAX_URL_CHARS);
  const url = text(raw.url, MAX_URL_CHARS);
  if (!link && !url) return null;

  // A date is echoed as it arrived: the page sends an ISO string and renders it through
  // `new Date()`, so narrowing this to a number would blank every date on a restored card. It is
  // still capped — it's the one field whose length nothing else bounded.
  const date =
    typeof raw.date === "string" ? (raw.date.length > MAX_DATE_CHARS ? null : raw.date) : typeof raw.date === "number" ? raw.date : null;

  return {
    title: text(raw.title, MAX_TITLE_CHARS),
    // The page's own filename stem, so a restored card can preview the name it will be saved under.
    name: text(raw.name, MAX_TITLE_CHARS),
    game: text(raw.game, 100),
    username: text(raw.username, 100),
    thumbnail: text(raw.thumbnail, MAX_URL_CHARS),
    link,
    // The signed CDN link. It's the user's own clips and the user's own tabs that receive it, and
    // without it a page that comes back can't re-probe sizes for clips it never saw.
    url,
    date,
    size: Number.isFinite(raw.size) && raw.size > 0 ? Math.floor(raw.size) : 0,
    // Whether the clip is in the next save. Absent means selected: a save job's work list is by
    // definition the clips the user chose, and those cards carry no `selected` field at all.
    selected: raw.selected !== false,
    // True once the size is final — probed, or closed out as unknowable. Without it a restored grid
    // keeps a "still counting" plus sign forever, because the page deliberately doesn't re-probe a
    // card that already has a size.
    probed: raw.probed === true,
    // True when Medal refused this clip's link, so a reload doesn't chase it again.
    linkFailed: raw.linkFailed === true,
    // When that refusal was last paid for. A refusal costs a whole clip page, so it's worth more
    // than a boolean: it's what lets a walk leave a refused clip alone for a while without giving up
    // on it forever. Absent on a card that has never been refused.
    linkFailedAt: text(raw.linkFailedAt, MAX_DATE_CHARS),
    // The file this clip was last saved as, and when. Both are only present on a card in the done
    // list: a clip leaves the queue the moment its file lands, and `savedAs` is the name the server
    // actually wrote (it de-dups collisions with `_2`), so it can't be re-derived from the page's
    // template.
    savedAs: text(raw.savedAs, MAX_FILENAME_CHARS),
    savedAt: text(raw.savedAt, MAX_DATE_CHARS),
    // True when the last batch to try this clip couldn't write it. A failed clip stays in the queue —
    // "retry" is pressing Download again — so the *fact* has to sit on the card or the page has
    // nothing to mark it with after a reload, and a second tab has nothing at all.
    failed: raw.failed === true,
    // When it last failed, and what the failure said. The time tells a user the mark isn't from last
    // week's attempt, and the message is the one thing about a failure they can act on ("no
    // downloadable link" and "the CDN hung" want different answers).
    failedAt: text(raw.failedAt, MAX_DATE_CHARS),
    failedMessage: text(raw.failedMessage, MAX_FAILURE_CHARS),
  };
}
