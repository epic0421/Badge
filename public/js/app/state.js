// @ts-check
// The one piece of shared state: the clips on the page.

/**
 * A clip as the page holds it.
 *
 * `link` is the clip's page on Medal (what the user pasted, or what a scrape returned) and is what
 * identifies a clip everywhere; `url` is the video file behind it, which costs a CDN or a clip-page
 * lookup to obtain and so may still be missing. The `sizeProbed`/`linkFailed` flags record lookups
 * already paid for, so a reload doesn't buy them again.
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
 * @property {boolean} [selected] False means the user unticked it; anything else is selected.
 * @property {string} [name] The page's own filename stem, for previewing the saved name.
 * @property {string} [savedAs] The file a save actually wrote this clip as, once it has. Present only
 *   on a clip in the done list, and unrecoverable afterwards: the name depends on the template that
 *   batch used, and on the `_2` suffixes it needed for collisions.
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
