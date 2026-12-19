// @ts-check
// How long a saved clip's name may be, and the only safe way to shorten one.
//
// The limit is a filesystem rule, not a preference: Linux and macOS both cap a single path
// component at 255 *bytes* of UTF-8, not 255 characters. That distinction is the whole reason this
// file exists — 120 Japanese characters is 360 bytes, so a name trimmed by character count can still
// fail the final rename with ENAMETOOLONG, after the clip has already been downloaded.
//
// Both ends need it: the name is built by shared/filename.js — in the browser, for the panel's
// preview, and on the server, for the file itself — and the writer sanitises the stem it was handed
// (see src/jobs/download-jobs.js), so a stem from anywhere is bounded too. The builder's budget has
// to be the smaller of the two, because the writer appends ".mp4" and a "_2" dedup suffix *after* the
// stem was finished.

// NAME_MAX on Linux and macOS.
export const MAX_NAME_BYTES = 255;
// What the browser may produce, leaving room for ".mp4" and a dedup suffix the server adds later:
// 255 - 4 (".mp4") - 5 ("_9999"), rounded down. The server trims the name it is handed to the same
// number, so a scripted client that skips the browser is bounded too.
export const MAX_STEM_BYTES = 240;

// How much of a batch folder's `MAX_NAME_BYTES` budget the `_9999` dedup suffix may need. A folder
// gets the same ceiling as a filename — it's a path component too, and a 100-character CJK username
// is 300 bytes, which `mkdir` refuses with ENAMETOOLONG — and the suffix has to be budgeted for up
// front, or the dedup that's meant to rescue a collision is the thing that tips a just-fits name over.
export const MAX_FOLDER_SUFFIX_BYTES = 5;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** How many bytes `text` takes as UTF-8, which is what the filesystem counts. */
/** @param {string} text @returns {number} */
export function utf8Bytes(text) {
  return encoder.encode(text).length;
}

/**
 * Cuts `text` to at most `maxBytes` of UTF-8, never mid-character.
 *
 * Slicing by byte count isn't enough on its own: a cut landing inside a three-byte CJK character or
 * a surrogate pair leaves a lone surrogate behind, which survives into the filename as a replacement
 * character. So the cut walks back to the start of the character it broke into — a UTF-8 continuation
 * byte always looks like `10xxxxxx`.
 */
/** @param {string} text @param {number} maxBytes @returns {string} */
export function truncateToBytes(text, maxBytes) {
  if (maxBytes <= 0) return "";
  const bytes = encoder.encode(text);
  if (bytes.length <= maxBytes) return text;

  let end = maxBytes;
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end -= 1;
  return decoder.decode(bytes.subarray(0, end));
}
