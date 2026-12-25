// @ts-check

/**
 * @typedef {object} Clip
 * @property {string} [link]
 * @property {string} [url]
 * @property {string} [title]
 * @property {string} [game]
 * @property {string} [username]
 * @property {string} [thumbnail]
 * @property {string | null} [date]
 * @property {number} [sizeBytes]
 * @property {boolean} [sizeProbed]
 * @property {boolean} [sizeQueued]
 * @property {boolean} [linkFailed]
 * @property {string} [linkFailedAt]
 * @property {boolean} [linkWaiting]
 * @property {boolean} [needsUrl]
 * @property {number} [index]
 * @property {boolean} [selected]
 * @property {string} [savedAs]
 * @property {string} [doneId]
 * @property {string} [savedAt]
 * @property {boolean} [failed]
 * @property {string} [failedAt]
 * @property {string} [failedMessage]
 */

/** @type {{ clips: Clip[], done: Clip[] }} */
export const state = {
  clips: [],
  done: [],
};
