// @ts-check
// The one piece of shared state: the clips on the page.

/**
 * A clip as the page holds it. `url` costs a CDN or a clip-page lookup to obtain and so may still be
 * missing; the `sizeProbed`/`linkFailed` flags record lookups already paid for, so a reload doesn't
 * buy them again.
 *
 * @typedef {object} Clip
 * @property {string} [link] Medal's page for the clip — its identity.
 * @property {string} [url] The video file, once obtained.
 * @property {string} [title]
 * @property {string} [game]
 * @property {string} [username]
 * @property {string} [thumbnail]
 * @property {string | null} [date] Upload date as a UTC ISO string.
 * @property {number} [sizeBytes] The clip's file size, 0 until probed.
 * @property {boolean} [sizeProbed] True once the size is final (probed, or given up on).
 * @property {boolean} [sizeQueued] Internal: already handed to the size pump.
 * @property {boolean} [linkFailed] True when the link was looked for and isn't there.
 * @property {string} [linkFailedAt] When it was refused, as a UTC ISO string — the age is what
 *   decides whether the clip is owed another lookup (see ../../../shared/link-retry.js).
 * @property {boolean} [linkWaiting] Internal: shown as "getting link…".
 * @property {boolean} [needsUrl] Internal: a disguised clip whose link is still owed.
 * @property {number} [index] This clip's position in the batch being saved, stamped by the Download
 *   press (see ./save-flow.js) and read by the renderer to decide which row may say "downloading".
 *   Page-only: the server numbers its own clips and never sends this back on a card.
 * @property {boolean} [selected] False means the user unticked it; anything else is selected.
 * @property {string} [savedAs] The file a save actually wrote this clip as, once it has. Present only
 *   on a clip in the done list, and unrecoverable afterwards: the name depends on the template that
 *   batch used, and on the `_2` suffixes it needed for collisions.
 * @property {string} [doneId] This record row's own handle, present only on a clip in the done list.
 *   The same clip can hold several rows — it saved, was asked for again, and saved again — so "remove
 *   this row" and "download this row again" are per-row and need the row, not the clip. A queue tile
 *   has none.
 * @property {string} [savedAt] When that file landed, as a UTC ISO string.
 * @property {boolean} [failed] True when the last batch to try this clip couldn't write it. A failed
 *   clip stays in the queue, so this is the only thing that tells a reload it has already been tried.
 * @property {string} [failedAt] When it last failed, as a UTC ISO string.
 * @property {string} [failedMessage] What the failure said, capped by the server at 200 characters.
 */

/**
 * The two lists the server holds: the queue the page works on, and the clips this server has saved.
 *
 * Both are replaced wholesale rather than mutated — the page is a renderer of server state, and an
 * array a caller has to splice is an array two places can disagree about.
 *
 * @type {{ clips: Clip[], done: Clip[] }}
 */
export const state = {
  clips: [],
  done: [],
};
